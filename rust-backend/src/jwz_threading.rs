//! Local RFC 5256 REFERENCES threading for guvercin.
//! Supply decoded subjects and comparable timestamps from one mailbox snapshot.
//! The local id (not the Message-ID) should uniquely identify a stored message.

use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Message {
    pub id: String,
    pub message_id: String,
    pub references: String,
    pub in_reply_to: String,
    pub subject: String,
    pub timestamp: i64,
}

/// Indices always address the original input slice. A conversation with several
/// roots represents siblings under a pruned, missing or synthetic parent.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ThreadForest {
    pub conversations: Vec<Conversation>,
    pub children: Vec<Vec<usize>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Conversation {
    pub roots: Vec<usize>,
    pub newest: i64,
}

pub fn normalize_subject(subject: &str) -> String {
    base_subject(subject).0
}

fn base_subject(subject: &str) -> (String, bool) {
    let folded = subject
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let mut s = folded.as_str();
    let mut reply = false;
    loop {
        if let Some(rest) = s.strip_suffix("(fwd)") {
            s = rest.trim_end();
            reply = true;
        } else if s.starts_with("[fwd:") && s.ends_with(']') {
            s = s[5..s.len() - 1].trim();
            reply = true;
        } else if let Some(tag) = s.strip_prefix('[') {
            let Some((label, rest)) = tag.split_once(']') else {
                break;
            };
            if label.contains('[') || rest.is_empty() {
                break;
            }
            s = rest.trim_start();
        } else {
            let Some((prefix, rest)) = s.split_once(':') else {
                break;
            };
            // Unicode lowercasing of capital dotted I produces i + combining dot.
            let prefix = prefix.trim_end();
            let prefix = match prefix.split_once('[') {
                Some((word, blob))
                    if blob.ends_with(']') && !blob[..blob.len() - 1].contains(['[', ']']) =>
                {
                    word.trim_end()
                }
                _ => prefix,
            };
            if !matches!(
                prefix,
                "re" | "fw"
                    | "fwd"
                    | "ynt"
                    | "ilt"
                    | "i\u{307}lt"
                    | "yanıt"
                    | "yanit"
                    | "ilet"
                    | "i\u{307}let"
                    | "aw"
                    | "wg"
                    | "tr"
            ) {
                break;
            }
            s = rest.trim_start();
            reply = true;
        }
    }
    (s.to_owned(), reply)
}

// Keep case significant. Normalize quoted local parts and quoted pairs so
// <"abc"@host> and <abc@host> address the same container.
fn canonical_id(raw: &str) -> Option<String> {
    let (local, host) = raw.trim().rsplit_once('@')?;
    let atom = |s: &str| {
        !s.is_empty()
            && !s.starts_with('.')
            && !s.ends_with('.')
            && !s.contains("..")
            && s.chars()
                .all(|c| !c.is_whitespace() && !c.is_control() && !r#"()<>[]:;@\,""#.contains(c))
    };
    let literal = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .is_some_and(|s| {
            !s.is_empty() && !s.contains(['[', ']']) && s.bytes().all(|c| c.is_ascii_graphic())
        });
    if (!literal && !atom(host)) || local.chars().any(char::is_control) {
        return None;
    }
    let mut key = String::new();
    if local.starts_with('"') {
        let mut chars = local.strip_prefix('"')?.strip_suffix('"')?.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => key.push(chars.next()?),
                '"' => return None,
                _ => key.push(c),
            }
        }
    } else {
        if !atom(local) {
            return None;
        }
        key.push_str(local);
    }
    if key.is_empty() {
        return None;
    }
    key.push('@');
    key.push_str(host);
    Some(key)
}

// Prefer bracketed ids over incidental addresses in surrounding prose.
// Also accept bare ids from stores that already stripped angle brackets.
fn ids(header: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut bare = String::new();
    let mut start = None;
    let mut depth = 0usize;
    let mut quoted = false;
    let mut escaped = false;
    let mut bracketed = false;
    for (i, c) in header.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match c {
            '\\' if quoted || depth > 0 => escaped = true,
            '(' if !quoted && start.is_none() => {
                depth += 1;
                bare.push(' ');
            }
            ')' if depth > 0 => depth -= 1,
            _ if depth > 0 => (),
            '"' => quoted = !quoted,
            _ if quoted => (),
            '<' => {
                start = Some(i + 1);
                bracketed = true;
            }
            '>' => {
                if let Some(begin) = start.take() {
                    result.extend(canonical_id(&header[begin..i]));
                }
            }
            _ if !bracketed => bare.push(c),
            _ => (),
        }
    }
    if !bracketed {
        result.extend(
            bare.split(|c: char| c.is_whitespace() || c == ',')
                .filter_map(canonical_id),
        );
    }
    result
}

#[derive(Default)]
struct Links {
    parent: Vec<Option<usize>>,
    // Disjoint sets permit cycle checks without walking long parent chains.
    representative: Vec<usize>,
    size: Vec<usize>,
}

impl Links {
    fn add(&mut self) -> usize {
        let i = self.parent.len();
        self.parent.push(None);
        self.representative.push(i);
        self.size.push(1);
        i
    }

    fn find(&mut self, mut i: usize) -> usize {
        while self.representative[i] != i {
            self.representative[i] = self.representative[self.representative[i]];
            i = self.representative[i];
        }
        i
    }

    fn link(&mut self, parent: usize, child: usize) {
        if self.parent[child].is_some() {
            return;
        }
        let (mut a, mut b) = (self.find(parent), self.find(child));
        if a == b {
            return;
        }
        if self.size[a] < self.size[b] {
            std::mem::swap(&mut a, &mut b);
        }
        self.representative[b] = a;
        self.size[a] += self.size[b];
        self.parent[child] = Some(parent);
    }
}

/// Stable local id order supplies sequence numbers for duplicate and cycle
/// resolution. Siblings are chronological. Conversations sort by last activity.
pub fn build_threads(messages: &[Message]) -> ThreadForest {
    let n = messages.len();
    let mut order: Vec<_> = (0..n).collect();
    order.sort_by_key(|&i| &messages[i]);
    let mut links = Links::default();
    let mut index = HashMap::new();
    for _ in messages {
        links.add();
    }
    for &i in &order {
        if let Some(key) = ids(&messages[i].message_id).into_iter().next() {
            index.entry(key).or_insert(i);
        }
    }

    // Direct evidence takes precedence over inferred adjacency in other
    // messages' References chains, including when a parent arrives late.
    let mut inferred = Vec::new();
    for i in order {
        let m = &messages[i];
        let mut refs = ids(&m.references);
        if refs.is_empty() {
            refs.extend(ids(&m.in_reply_to).into_iter().take(1));
        }
        let mut previous = None;
        for key in refs {
            let current = *index.entry(key).or_insert_with(|| links.add());
            if current == i {
                continue;
            }
            if let Some(p) = previous {
                inferred.push((p, current));
            }
            previous = Some(current);
        }
        if let Some(p) = previous {
            links.link(p, i);
        }
    }
    for (p, c) in inferred {
        links.link(p, c);
    }

    let mut edges = vec![Vec::new(); links.parent.len()];
    let mut roots = Vec::new();
    for (i, parent) in links.parent.into_iter().enumerate() {
        if let Some(p) = parent {
            edges[p].push(i);
        } else {
            roots.push(i);
        }
    }
    let chronological = |&i: &usize| (messages[i].timestamp, &messages[i]);
    let mut forest = ThreadForest {
        children: vec![Vec::new(); n],
        ..Default::default()
    };
    let mut groups: BTreeMap<String, Vec<(Conversation, bool)>> = BTreeMap::new();
    for root in roots {
        let mut thread = Conversation {
            roots: Vec::new(),
            newest: i64::MIN,
        };
        // Carry the nearest real ancestor through arbitrarily many dummies.
        let mut stack = vec![(root, None::<usize>)];
        while let Some((i, mut parent)) = stack.pop() {
            if i < n {
                thread.newest = thread.newest.max(messages[i].timestamp);
                if let Some(p) = parent {
                    forest.children[p].push(i);
                } else {
                    thread.roots.push(i);
                }
                parent = Some(i);
            }
            stack.extend(edges[i].iter().map(|&child| (child, parent)));
        }
        thread.roots.sort_by_key(chronological);
        let Some(&first) = thread.roots.first() else {
            continue;
        };
        let (subject, reply) = base_subject(&messages[first].subject);
        if subject.is_empty() {
            forest.conversations.push(thread);
        } else {
            groups.entry(subject).or_default().push((thread, reply));
        }
    }

    for mut group in groups.into_values() {
        // RFC 5256 step 5 prefers an existing dummy, then a non-reply.
        // Two originals or two replies remain siblings under a virtual root.
        group.sort_by_key(|(t, reply)| (t.roots.len() == 1, *reply, chronological(&t.roots[0])));
        let mut iter = group.into_iter();
        let (mut thread, reply) = iter.next().unwrap();
        for (other, is_reply) in iter {
            thread.newest = thread.newest.max(other.newest);
            if thread.roots.len() == 1 && !reply && is_reply {
                forest.children[thread.roots[0]].extend(other.roots);
            } else {
                thread.roots.extend(other.roots);
            }
        }
        thread.roots.sort_by_key(chronological);
        forest.conversations.push(thread);
    }
    for children in &mut forest.children {
        children.sort_by_key(chronological);
    }
    forest
        .conversations
        .sort_by_key(|t| (std::cmp::Reverse(t.newest), chronological(&t.roots[0])));
    forest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, refs: &str, subject: &str, timestamp: i64) -> Message {
        Message {
            id: id.into(),
            message_id: format!("<{id}@x>"),
            references: refs.into(),
            subject: subject.into(),
            timestamp,
            ..Default::default()
        }
    }

    // Check reachability, uniqueness and activity on every fixture.
    fn run(ms: &[Message]) -> ThreadForest {
        let f = build_threads(ms);
        let mut seen = vec![false; ms.len()];
        let mut last = i64::MAX;
        for t in &f.conversations {
            assert!(!t.roots.is_empty());
            let mut stack = t.roots.clone();
            let mut newest = i64::MIN;
            while let Some(i) = stack.pop() {
                assert!(!std::mem::replace(&mut seen[i], true));
                newest = newest.max(ms[i].timestamp);
                stack.extend(&f.children[i]);
            }
            assert_eq!(t.newest, newest);
            assert!(last >= newest);
            last = newest;
        }
        assert!(seen.into_iter().all(|s| s));
        f
    }

    macro_rules! subjects {
        ($($name:ident: $input:literal => $expected:literal),* $(,)?) => {$(
            #[test]
            fn $name() { assert_eq!(normalize_subject($input),$expected); }
        )*}
    }
    subjects! {
        english_reply: "rE: Hello" => "hello",
        english_forward: "Fwd:Hello" => "hello",
        english_short: "FW : Hello" => "hello",
        turkish_reply: "Ynt: Merhaba" => "merhaba",
        turkish_forward: "İlt: Merhaba" => "merhaba",
        turkish_long_reply: "YANIT: Yanıt: Merhaba" => "merhaba",
        turkish_long_forward: "İlet: ilet: Merhaba" => "merhaba",
        german_reply: "Aw: Hallo" => "hallo",
        german_forward: "WG: Hallo" => "hallo",
        french_forward: "Tr: Bonjour" => "bonjour",
        list_tags: "[news] [dev] Patch" => "patch",
        nested: " [list] re: [foo] İLT: Aw: Tr:  X" => "x",
        whitespace: "  A\r\n\t B   C " => "a b c",
        numbered: "Re[12]: Fw [2]: X" => "x",
        wrapped: "[Fwd: Re: Hello (fwd)]" => "hello",
        trailer: "Topic (FWD) (fwd)" => "topic",
        lone_tag: "[important]" => "[important]",
        incomplete_tag: "[urgent Re: X" => "[urgent re: x",
        ordinary_colon: "Report: Re: News" => "report: re: news",
        embedded: "A [tag] Re: B" => "a [tag] re: b",
        empty_prefixes: "Re: fw: " => "",
        unicode: "Re: Çağrı 🌍" => "çağrı 🌍",
    }

    #[test]
    fn empty() {
        assert_eq!(run(&[]), ThreadForest::default());
    }
    #[test]
    fn independent_blank_subjects() {
        assert_eq!(
            run(&[msg("a", "", "", 0), msg("b", "", "Re:", 1)])
                .conversations
                .len(),
            2
        );
    }
    #[test]
    fn explicit_over_subject() {
        let f = run(&[
            msg("a", "", "one", 1),
            msg("b", "<a@x>", "Re: two", 2),
            msg("c", "", "two", 3),
        ]);
        assert_eq!(f.children[0], [1]);
        assert_eq!(f.conversations.len(), 2);
    }
    #[test]
    fn reply_to_first_only() {
        let mut b = msg("b", "", "", 0);
        b.in_reply_to = "text <a@x> <c@x>".into();
        let f = run(&[msg("a", "", "", 0), b, msg("c", "", "", 0)]);
        assert_eq!(f.children[0], [1]);
        assert_eq!(f.conversations.len(), 2);
    }
    #[test]
    fn invalid_references_fall_back() {
        let mut b = msg("b", "garbage <> <bad>", "", 0);
        b.in_reply_to = "a@x".into();
        assert_eq!(run(&[msg("a", "", "", 0), b]).children[0], [1]);
    }
    #[test]
    fn references_win() {
        let mut b = msg("b", "<a@x>", "", 0);
        b.in_reply_to = "<c@x>".into();
        assert_eq!(
            run(&[msg("a", "", "", 0), b, msg("c", "", "", 0)]).children[0],
            [1]
        );
    }
    #[test]
    fn folded_chain() {
        let f = run(&[
            msg("c", "<a@x>\r\n <b@x>", "", 1),
            msg("a", "", "", 2),
            msg("b", "", "", 3),
        ]);
        assert_eq!(f.children[1], [2]);
        assert_eq!(f.children[2], [0]);
    }
    #[test]
    fn direct_over_inferred() {
        let f = run(&[
            msg("a", "<b@x><c@x>", "", 1),
            msg("b", "", "", 2),
            msg("c", "<d@x>", "", 3),
            msg("d", "", "", 4),
        ]);
        assert_eq!(f.children[3], [2]);
        assert_eq!(f.children[2], [0]);
        assert!(f.children[1].is_empty());
    }
    #[test]
    fn missing_middle() {
        let f = run(&[
            msg("a", "", "", 0),
            msg("b", "<a@x><gone@x><lost@x>", "", 1),
        ]);
        assert_eq!(f.children[0], [1]);
    }
    #[test]
    fn shared_missing_root() {
        let f = run(&[msg("a", "<gone@x>", "a", 2), msg("b", "<gone@x>", "b", 1)]);
        assert_eq!(f.conversations[0].roots, [1, 0]);
    }
    #[test]
    fn single_dummy_promoted_before_subject_merge() {
        let f = run(&[msg("a", "<gone@x>", "a", 2), msg("b", "", "Re: a", 1)]);
        assert_eq!(f.children[0], [1]);
    }
    #[test]
    fn missing_ids_are_unique() {
        let f = run(&[Message::default(), Message::default()]);
        assert_eq!(f.conversations.len(), 2);
    }
    #[test]
    fn duplicate_owner_is_stable() {
        let mut duplicate = msg("z", "", "", 0);
        duplicate.message_id = "<a@x>".into();
        let f = run(&[duplicate, msg("a", "", "", 1), msg("b", "<a@x>", "", 2)]);
        assert_eq!(f.children[1], [2]);
        assert!(f.children[0].is_empty());
    }
    #[test]
    fn quoted_id() {
        assert_eq!(ids(r#"<"a\b"@x>"#), ["ab@x"]);
    }
    #[test]
    fn case_sensitive_ids() {
        assert_eq!(
            run(&[msg("a", "", "", 0), msg("b", "<A@x>", "", 1)])
                .conversations
                .len(),
            2
        );
    }
    #[test]
    fn malformed_ids() {
        assert!(ids("<a@@b> <@x> <a@> <a b@x> <a@x").is_empty());
    }
    #[test]
    fn self_reference() {
        let f = run(&[msg("a", "<a@x>", "", 1)]);
        assert_eq!(f.conversations[0].roots, [0]);
    }
    #[test]
    fn repeated_refs() {
        let f = run(&[msg("a", "", "", 1), msg("b", "<a@x><a@x><b@x>", "", 2)]);
        assert_eq!(f.children[0], [1]);
    }
    #[test]
    fn mutual_cycle() {
        let f = run(&[msg("a", "<b@x>", "", 1), msg("b", "<a@x>", "", 2)]);
        assert_eq!(f.children[1], [0]);
        assert_eq!(f.conversations[0].roots, [1]);
    }
    #[test]
    fn cyclic_permutations() {
        let mut ms = [
            msg("a", "<b@x>", "", 1),
            msg("b", "<c@x>", "", 2),
            msg("c", "<a@x>", "", 3),
        ];
        for _ in 0..3 {
            let f = run(&ms);
            let root = f.conversations[0].roots[0];
            assert_eq!(ms[root].id, "c");
            assert_eq!(ms[f.children[root][0]].id, "b");
            ms.rotate_left(1);
        }
    }
    #[test]
    fn originals_are_peers() {
        assert_eq!(
            run(&[msg("a", "", "Topic", 2), msg("b", "", "[list] topic", 1)]).conversations[0]
                .roots,
            [1, 0]
        );
    }
    #[test]
    fn replies_are_peers() {
        assert_eq!(
            run(&[msg("a", "", "Ynt: Topic", 2), msg("b", "", "Aw: topic", 1)]).conversations[0]
                .roots,
            [1, 0]
        );
    }
    #[test]
    fn original_preferred_even_if_later() {
        assert_eq!(
            run(&[
                msg("a", "", "[list] İlet: Topic", 1),
                msg("b", "", "topic", 2)
            ])
            .children[1],
            [0]
        );
    }
    #[test]
    fn dummy_groups_merge() {
        let f = run(&[
            msg("a", "<x@x>", "same", 1),
            msg("b", "<x@x>", "other", 2),
            msg("c", "<y@x>", "same", 3),
            msg("d", "<y@x>", "different", 4),
        ]);
        assert_eq!(f.conversations[0].roots, [0, 1, 2, 3]);
    }
    #[test]
    fn newest_descendant_first() {
        let f = run(&[
            msg("a", "", "", 1),
            msg("b", "<a@x>", "", 2),
            msg("c", "<b@x>", "", 9),
            msg("d", "", "", 8),
        ]);
        assert_eq!(f.conversations[0].roots, [0]);
    }
    #[test]
    fn siblings_by_date_then_id() {
        let f = run(&[
            msg("a", "", "", 0),
            msg("d", "<a@x>", "", 3),
            msg("c", "<a@x>", "", 2),
            msg("b", "<a@x>", "", 2),
        ]);
        assert_eq!(f.children[0], [3, 2, 1]);
    }
    #[test]
    fn extreme_times() {
        let f = run(&[msg("b", "", "", i64::MIN), msg("a", "", "", i64::MAX)]);
        assert_eq!(f.conversations[0].roots, [1]);
    }
    #[test]
    fn deep_cycle_on_small_stack() {
        std::thread::Builder::new()
            .stack_size(128 * 1024)
            .spawn(|| {
                let ms: Vec<_> = (0..20000)
                    .map(|i| msg(&i.to_string(), &format!("<{}@x>", (i + 1) % 20000), "", i))
                    .collect();
                let f = run(&ms);
                assert_eq!(f.conversations.len(), 1);
                assert_eq!(f.children.iter().map(Vec::len).sum::<usize>(), 19999);
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn nested_comments_are_ignored() {
        assert_eq!(ids(r"(outer (nested) \) <fake@x>) <a@x>"), ["a@x"]);
        assert_eq!(ids("a@x (fake@x)"), ["a@x"]);
    }
    #[test]
    fn quoted_angle_brackets() {
        assert_eq!(ids(r#"<"a>b<c"@x>"#), ["a>b<c@x"]);
    }
    #[test]
    fn invalid_atoms() {
        assert!(ids("<a..b@x> <.a@x> <a@x.> <a,b@x> <a@x;y>").is_empty());
    }
    #[test]
    fn literal_domain() {
        assert_eq!(ids("<abc@[IPv6:::1]>"), ["abc@[IPv6:::1]"]);
    }
}
