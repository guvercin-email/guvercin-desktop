//! Local previews only. Both endpoints accept a rule under "rule", e.g.
//! {"rule":{"conditions":{"matchAll":[{"field":"subject","operator":"contains",
//! "value":"invoice"}]},"actions":[{"type":"mark_read"}]}}.
//! Dry-run also takes "messages". Reasons are JSON pointers into the rule.
//! Missing fields never match, even for negative predicates.

use crate::{error::AppError, mail_routes::MailAppState, rules_engine::RuleAction};
use axum::{extract::DefaultBodyLimit, routing::post, Json, Router};
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/rules/v2/validate", post(validate))
        .route("/api/rules/v2/dry-run", post(dry_run))
        .layer(DefaultBodyLimit::max(512 * 1024))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Validation {
    rule: Rule,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    rule: Rule,
    messages: Vec<Message>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    conditions: Value,
    actions: Vec<RuleAction>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    id: Value,
    from: Option<String>,
    to: Option<String>,
    subject: Option<String>,
    folder: Option<String>,
    has_attachments: Option<bool>,
    size_bytes: Option<u64>,
    list_id: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Node {
    All {
        #[serde(rename = "matchAll")]
        children: Vec<Value>,
    },
    Any {
        #[serde(rename = "matchAny")]
        children: Vec<Value>,
    },
    Leaf {
        field: Field,
        operator: Operator,
        value: Value,
        header: Option<String>,
    },
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Field {
    From,
    To,
    Subject,
    Folder,
    HasAttachments,
    SizeBytes,
    ListId,
    Headers,
}
#[derive(Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Operator {
    Equals,
    NotEquals,
    Contains,
    NotContains,
    StartsWith,
    EndsWith,
    Regex,
    Gt,
    Gte,
    Lt,
    Lte,
}

struct Clause {
    path: String,
    field: Field,
    header: Option<String>,
    test: Test,
}
enum Test {
    Text(Operator, String),
    Pattern(Regex),
    Flag(bool),
    Range(u64, u64),
    Exclude(u64),
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::BadRequest(message.into())
}
fn valid_text(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 512 && !s.contains('\0')
}
fn valid_header(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_graphic() && b != b':')
}

impl Test {
    fn compile(field: &Field, op: Operator, value: Value, path: &str) -> Result<Self, AppError> {
        use Operator::*;
        let invalid = || bad(format!("{path}: invalid operator or value for field"));
        Ok(match field {
            Field::HasAttachments => {
                let flag = value.as_bool().ok_or_else(invalid)?;
                Self::Flag(match op {
                    Equals => flag,
                    NotEquals => !flag,
                    _ => return Err(invalid()),
                })
            }
            Field::SizeBytes => {
                let n = value.as_u64().ok_or_else(invalid)?;
                match op {
                    Equals => Self::Range(n, n),
                    NotEquals => Self::Exclude(n),
                    Gt => Self::Range(n.checked_add(1).ok_or_else(invalid)?, u64::MAX),
                    Gte => Self::Range(n, u64::MAX),
                    Lt => Self::Range(0, n.checked_sub(1).ok_or_else(invalid)?),
                    Lte => Self::Range(0, n),
                    _ => return Err(invalid()),
                }
            }
            _ => {
                let s = value
                    .as_str()
                    .filter(|s| valid_text(s))
                    .ok_or_else(invalid)?;
                match op {
                    Regex if s.len() <= 128 => Self::Pattern(
                        RegexBuilder::new(s)
                            .case_insensitive(true)
                            .nest_limit(12)
                            .size_limit(128 * 1024)
                            .dfa_size_limit(256 * 1024)
                            .build()
                            .map_err(|_| bad(format!("{path}: invalid or too complex regex")))?,
                    ),
                    Equals | NotEquals | Contains | NotContains | StartsWith | EndsWith => {
                        Self::Text(op, s.to_lowercase())
                    }
                    _ => return Err(invalid()),
                }
            }
        })
    }
    fn matches_text(&self, input: &str) -> bool {
        use Operator::*;
        match self {
            Self::Pattern(re) => re.is_match(input),
            Self::Text(op, s) => {
                let v = input.to_lowercase();
                match op {
                    Equals => v == *s,
                    NotEquals => v != *s,
                    Contains => v.contains(s.as_str()),
                    NotContains => !v.contains(s.as_str()),
                    StartsWith => v.starts_with(s.as_str()),
                    EndsWith => v.ends_with(s.as_str()),
                    _ => false,
                }
            }
            _ => false,
        }
    }
}

impl Clause {
    fn matches(&self, m: &Message) -> bool {
        let text = match self.field {
            Field::From => &m.from,
            Field::To => &m.to,
            Field::Subject => &m.subject,
            Field::Folder => &m.folder,
            Field::ListId => &m.list_id,
            Field::Headers => {
                return self
                    .header
                    .as_ref()
                    .and_then(|key| m.headers.get(key))
                    .is_some_and(|s| self.test.matches_text(s))
            }
            Field::HasAttachments => {
                return matches!(self.test,Test::Flag(b) if Some(b)==m.has_attachments)
            }
            Field::SizeBytes => {
                return m.size_bytes.is_some_and(|n| match self.test {
                    Test::Range(lo, hi) => (lo..=hi).contains(&n),
                    Test::Exclude(x) => x != n,
                    _ => false,
                })
            }
        };
        text.as_ref().is_some_and(|s| self.test.matches_text(s))
    }
}

// Expand into bounded alternatives for contradiction checks. Each leaf is
// compiled and evaluated once, even when referenced by several alternatives.
type Branches = Vec<Vec<usize>>;
#[derive(Default)]
struct Plan {
    clauses: Vec<Clause>,
    nodes: usize,
    patterns: usize,
}

impl Plan {
    fn expand(&mut self, raw: Value, path: String, depth: usize) -> Result<Branches, AppError> {
        self.nodes += 1;
        if depth > 8 || self.nodes > 64 {
            return Err(bad("Rule exceeds depth 8 or 64 nodes"));
        }
        let node: Node = serde_json::from_value(raw).map_err(|_| {
            bad(format!(
                "{path}: expected matchAll, matchAny or a valid clause"
            ))
        })?;
        let all = matches!(node, Node::All { .. });
        let children = match node {
            Node::All { children } | Node::Any { children } => children,
            Node::Leaf {
                field,
                operator,
                value,
                header,
            } => {
                if field == Field::Headers {
                    if !header.as_deref().is_some_and(valid_header) {
                        return Err(bad(format!("{path}: invalid header name")));
                    }
                } else if header.is_some() {
                    return Err(bad(format!("{path}: unexpected header")));
                }
                if operator == Operator::Regex {
                    self.patterns += 1;
                    if self.patterns > 4 {
                        return Err(bad("At most four regex clauses"));
                    }
                }
                let test = Test::compile(&field, operator, value, &path)?;
                let index = self.clauses.len();
                self.clauses.push(Clause {
                    field,
                    test,
                    path,
                    header: header.map(|s| s.to_ascii_lowercase()),
                });
                return Ok(vec![vec![index]]);
            }
        };
        if children.is_empty() {
            return Err(bad(format!("{path}: empty condition group")));
        }
        let key = if all { "matchAll" } else { "matchAny" };
        let mut result: Branches = if all { vec![vec![]] } else { vec![] };
        for (i, child) in children.into_iter().enumerate() {
            let next = self.expand(child, format!("{path}/{key}/{i}"), depth + 1)?;
            let count = if all {
                result.len() * next.len()
            } else {
                result.len() + next.len()
            };
            if count > 128 {
                return Err(bad("Rule exceeds 128 alternatives"));
            }
            if all {
                let mut product = Vec::with_capacity(count);
                for prefix in &result {
                    for suffix in &next {
                        product.push(prefix.iter().chain(suffix).copied().collect());
                    }
                }
                result = product;
            } else {
                result.extend(next)
            }
        }
        Ok(result)
    }

    fn possible(&self, branch: &[usize], destination: Option<&str>) -> bool {
        use Operator::*;
        use Test::*;
        let (mut low, mut high) = (0, u64::MAX);
        let mut excluded = HashSet::new();
        for &i in branch {
            let a = &self.clauses[i];
            if let Some(folder) = destination {
                if a.field == Field::Folder && !a.test.matches_text(folder) {
                    return false;
                }
            }
            match a.test {
                Range(lo, hi) => {
                    low = low.max(lo);
                    high = high.min(hi)
                }
                Exclude(n) => {
                    excluded.insert(n);
                }
                _ => {}
            }
            for &j in branch {
                let b = &self.clauses[j];
                if a.field != b.field || a.header != b.header {
                    continue;
                }
                let conflict = match (&a.test, &b.test) {
                    (Flag(x), Flag(y)) => x != y,
                    (Text(Equals, x), Text(_, _)) => !b.test.matches_text(x),
                    (Text(Contains | StartsWith | EndsWith, x), Text(NotContains, y)) => {
                        x.contains(y.as_str())
                    }
                    (Text(StartsWith, x), Text(StartsWith, y)) => {
                        !x.starts_with(y.as_str()) && !y.starts_with(x.as_str())
                    }
                    (Text(EndsWith, x), Text(EndsWith, y)) => {
                        !x.ends_with(y.as_str()) && !y.ends_with(x.as_str())
                    }
                    _ => false,
                };
                if conflict {
                    return false;
                }
            }
        }
        low <= high
            && high - low
                >= excluded
                    .iter()
                    .filter(|&n| (low..=high).contains(n))
                    .count() as u64
    }
}

fn compile(rule: Rule) -> Result<(Plan, Branches, Vec<RuleAction>), AppError> {
    if !(1..=16).contains(&rule.actions.len()) {
        return Err(bad("Expected 1 to 16 actions"));
    }
    let mut destination = None;
    let mut delete = false;
    for (i, action) in rule.actions.iter().enumerate() {
        if rule.actions[..i].contains(action) {
            return Err(bad("Duplicate action"));
        }
        match action {
            RuleAction::MoveToFolder { folder } => {
                if !valid_text(folder) || destination.is_some() {
                    return Err(bad("Expected one non-empty destination"));
                }
                destination = Some(folder.as_str());
            }
            RuleAction::AddLabel { label } if !valid_text(label) => {
                return Err(bad("Invalid label"))
            }
            RuleAction::Delete => delete = true,
            _ => {}
        }
    }
    if delete && destination.is_some() {
        return Err(bad("Cannot move and delete together"));
    }
    let mut plan = Plan::default();
    let mut branches = plan.expand(rule.conditions, "/conditions".into(), 1)?;
    branches.retain(|branch| plan.possible(branch, None));
    if branches.is_empty() {
        return Err(bad("Contradictory conditions"));
    }
    // A move can retrigger this rule if the destination still matches.
    if destination.is_some() && branches.iter().any(|b| plan.possible(b, destination)) {
        return Err(bad(
            "Move may retrigger rule; exclude the destination folder",
        ));
    }
    Ok((plan, branches, rule.actions))
}

async fn validate(Json(input): Json<Validation>) -> Result<Json<Value>, AppError> {
    let (plan, _, _) = compile(input.rule)?;
    Ok(Json(json!({"valid":true,"clauseCount":plan.clauses.len()})))
}
async fn dry_run(Json(input): Json<Preview>) -> Result<Json<Value>, AppError> {
    preview(input).map(Json)
}
fn preview(input: Preview) -> Result<Value, AppError> {
    if input.messages.len() > 500 {
        return Err(bad("At most 500 messages"));
    }
    let (plan, branches, actions) = compile(input.rule)?;
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    let mut reasons = Vec::new();
    for mut m in input.messages {
        if !(m.id.is_u64() || m.id.as_str().is_some_and(valid_text)) || !seen.insert(m.id.clone()) {
            return Err(bad(
                "Expected unique string or unsigned integer message IDs",
            ));
        }
        let mut headers = HashMap::new();
        for (key, value) in m.headers {
            if !valid_header(&key) || headers.insert(key.to_ascii_lowercase(), value).is_some() {
                return Err(bad("Invalid or duplicate header name"));
            }
        }
        m.headers = headers;
        let hits: Vec<_> = plan.clauses.iter().map(|c| c.matches(&m)).collect();
        // Report the first successful alternative, without partial matches
        // from failed siblings or any message content.
        if let Some(branch) = branches.iter().find(|b| b.iter().all(|&i| hits[i])) {
            let paths: Vec<_> = branch.iter().map(|&i| &plan.clauses[i].path).collect();
            reasons.push(json!({"id":m.id,"conditions":paths}));
            ids.push(m.id);
        }
    }
    let projected: Vec<_> = actions
        .iter()
        .map(|a| json!({"action":a,"count":ids.len()}))
        .collect();
    Ok(json!({"matchedMessageIds":ids,"matchReasons":reasons,"projectedActions":projected}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf(field: &str, operator: &str, value: impl Into<Value>) -> Value {
        let value: Value = value.into();
        json!({"field":field,"operator":operator,"value":value})
    }
    fn rule(conditions: Value) -> Rule {
        Rule {
            conditions,
            actions: vec![RuleAction::MarkRead],
        }
    }
    fn run(conditions: Value, messages: Value) -> Result<Value, AppError> {
        preview(Preview {
            rule: rule(conditions),
            messages: serde_json::from_value(messages).unwrap(),
        })
    }

    #[test]
    fn nested_groups_report_only_complete_paths_and_count_actions() {
        let conditions = json!({"matchAll":[
        leaf("from","endsWith","@example.org"),
        {"matchAny":[{"matchAll":[leaf("subject","contains","sale"),leaf("sizeBytes","gt",500)]},
        leaf("hasAttachments","equals",true)]}
        ]});
        let result=run(conditions,json!([
 {"id":"a","from":"A@EXAMPLE.ORG","subject":"Sale","sizeBytes":500,"hasAttachments":true},
 {"id":2,"from":"b@example.org","subject":"SALE","sizeBytes":501},
 {"id":3,"hasAttachments":true},
 {"id":4,"from":"c@example.org","subject":"sale","sizeBytes":499}
 ])).unwrap();
        assert_eq!(result["matchedMessageIds"], json!(["a", 2]));
        assert_eq!(
            result["matchReasons"][0],
            json!({"id":"a","conditions":["/conditions/matchAll/0","/conditions/matchAll/1/matchAny/1"]})
        );
        assert_eq!(
            result["projectedActions"],
            json!([{"action":{"type":"mark_read"},"count":2}])
        );
    }

    #[test]
    fn header_names_and_text_are_case_insensitive() {
        let filter = json!({"matchAll":[
        {"field":"headers","header":"X-Tag","operator":"equals","value":"blue"},
        leaf("to","startsWith","team"),leaf("listId","contains","dev"),
        leaf("folder","notEquals","trash"),leaf("subject","regex","^issue [0-9]+$")
        ]});
        let result=run(filter,json!([{"id":1,"headers":{"x-TAG":"BLUE"},"to":"Team@example.org","listId":"Dev.list","folder":"Inbox","subject":"Issue 123"}])).unwrap();
        assert_eq!(result["matchedMessageIds"], json!([1]));
    }

    #[test]
    fn missing_data_never_satisfies_negative_tests() {
        for condition in [
            leaf("subject", "notContains", "x"),
            leaf("sizeBytes", "notEquals", 1),
            leaf("hasAttachments", "equals", false),
        ] {
            let result = run(condition, json!([{"id":1}])).unwrap();
            assert_eq!(result["matchedMessageIds"], json!([]));
            assert_eq!(result["projectedActions"][0]["count"], 0);
        }
    }

    #[test]
    fn rejects_invalid_trees_and_types() {
        for condition in [
            json!({"matchAll":[]}),
            json!({"matchAny":[]}),
            json!({"matchAny":[leaf("from","equals","x")],"matchAll":[]}),
            leaf("unknown", "equals", "x"),
            leaf("from", "unknown", "x"),
            leaf("subject", "contains", "  "),
            leaf("folder", "gt", 1),
            leaf("headers", "equals", "x"),
            leaf("hasAttachments", "equals", "true"),
            leaf("sizeBytes", "lt", 0),
            leaf("sizeBytes", "gt", u64::MAX),
            leaf("sizeBytes", "gte", -1),
            leaf("sizeBytes", "equals", 1.5),
        ] {
            assert!(compile(rule(condition.clone())).is_err(), "{condition}")
        }
    }

    #[test]
    fn contradictions_are_branch_local() {
        let positive = leaf("folder", "equals", "INBOX");
        let negative = leaf("folder", "notEquals", "inbox");
        assert!(compile(rule(json!({"matchAny":[positive,negative]}))).is_ok());
        let impossible =
            json!({"matchAll":[positive,{"matchAny":[negative,leaf("folder","contains","spam")]}]});
        assert!(compile(rule(impossible.clone())).is_err());
        assert!(compile(rule(json!({"matchAny":[impossible,positive]}))).is_ok());
        for pair in [
            [
                leaf("hasAttachments", "equals", true),
                leaf("hasAttachments", "equals", false),
            ],
            [
                leaf("subject", "contains", "abc"),
                leaf("subject", "notContains", "B"),
            ],
            [leaf("sizeBytes", "lte", 10), leaf("sizeBytes", "gt", 10)],
        ] {
            assert!(compile(rule(json!({"matchAll":pair}))).is_err())
        }
        assert!(compile(rule(json!({"matchAll":[leaf("sizeBytes","gt",8),leaf("sizeBytes","lt",10),leaf("sizeBytes","notEquals",9)]}))).is_err());
    }

    #[test]
    fn actions_must_be_meaningful_and_moves_must_stop_matching() {
        let moving = RuleAction::MoveToFolder {
            folder: "Archive".into(),
        };
        for actions in [
            vec![],
            vec![RuleAction::Star, RuleAction::Star],
            vec![RuleAction::AddLabel { label: " ".into() }],
            vec![moving.clone(), RuleAction::Delete],
            vec![RuleAction::MoveToFolder {
                folder: String::new(),
            }],
        ] {
            assert!(compile(Rule {
                conditions: leaf("folder", "equals", "inbox"),
                actions
            })
            .is_err())
        }
        for (conditions, ok) in [
            (leaf("folder", "equals", "archive"), false),
            (leaf("subject", "contains", "mail"), false),
            (leaf("folder", "notEquals", "archive"), true),
            (
                json!({"matchAny":[leaf("folder","equals","inbox"),leaf("from","equals","x")]}),
                false,
            ),
        ] {
            assert_eq!(
                compile(Rule {
                    conditions,
                    actions: vec![moving.clone()]
                })
                .is_ok(),
                ok
            )
        }
    }

    #[test]
    fn bounds_regex_and_tree_work() {
        for pattern in [
            "(".to_owned(),
            "a".repeat(129),
            "a{1000}{1000}".into(),
            "(a)\\1".into(),
        ] {
            assert!(compile(rule(leaf("subject", "regex", pattern))).is_err())
        }
        let re = leaf("subject", "regex", "abc");
        assert!(compile(rule(json!({"matchAll":vec![re;5]}))).is_err());
        let mut node = leaf("subject", "equals", "x");
        assert!(compile(rule(json!({"matchAll":vec![node.clone();64]}))).is_err());
        let choice = json!({"matchAny":[node,node]});
        assert!(compile(rule(json!({"matchAll":vec![choice;8]}))).is_err());
        for _ in 0..8 {
            node = json!({"matchAll":[node]})
        }
        assert!(compile(rule(node)).is_err());
    }

    #[test]
    fn rejects_ambiguous_or_excessive_batches() {
        for messages in [
            json!([{"id":1},{"id":1}]),
            json!([{"id":null}]),
            json!([{"id":1,"headers":{"X":"a","x":"b"}}]),
            json!(vec![json!({"id":1}); 501]),
        ] {
            assert!(run(leaf("from", "equals", "x"), messages).is_err())
        }
    }
}
