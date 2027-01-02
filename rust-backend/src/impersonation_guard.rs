//! Local heuristics only. Safe means no signal fired, never proof of identity.
//! Supply decoded display text and bare mailbox addresses from the mail parser.
//! Keep the trusted contact list independent of incoming message headers.

use regex::Regex;
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::LazyLock;
use unicode_script::{Script, UnicodeScript};

#[derive(Default)]
pub struct Sender<'a> {
    pub from: &'a str,
    pub display_name: &'a str,
    pub reply_to: &'a [&'a str],
    pub return_path: Option<&'a str>,
}

pub struct Contact<'a> {
    pub address: &'a str,
    pub name: &'a str,
    pub vip: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize, Clone, Copy, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Safe,
    Caution,
    HighRisk,
}

#[derive(Debug, PartialEq, Eq, Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Code {
    InvalidFrom,
    MixedScript,
    Homograph,
    PunycodeLookalike,
    SimilarDomain,
    BrandLookalike,
    DisplayEmailMismatch,
    ContactNameMismatch,
    VipImpersonation,
    ReplyToMismatch,
    ReturnPathMismatch,
    InvalidDestination,
}

#[derive(Debug, Serialize)]
pub struct Reason {
    pub code: Code,
    pub message: &'static str,
    pub risk: Risk,
}

#[derive(Debug, Serialize)]
pub struct Verdict {
    pub risk: Risk,
    pub reasons: Vec<Reason>,
}

impl Verdict {
    fn flag(&mut self, code: Code, risk: Risk, message: &'static str) {
        self.risk = self.risk.max(risk);
        if let Some(old) = self.reasons.iter_mut().find(|r| r.code == code) {
            old.risk = old.risk.max(risk);
        } else {
            self.reasons.push(Reason {
                code,
                risk,
                message,
            });
        }
    }
}

struct Domain {
    ascii: String,
    unicode: String,
    org: String,
    label: String,
}

impl Domain {
    fn parse(raw: &str) -> Option<Self> {
        let raw = raw.strip_suffix('.').unwrap_or(raw);
        if raw.len() > 1024 {
            return None;
        }
        let ascii = idna::domain_to_ascii_strict(raw).ok()?;
        let org = psl::domain_str(&ascii).unwrap_or(&ascii).to_owned();
        let (unicode, status) = idna::domain_to_unicode(&ascii);
        status.ok()?;
        let label = idna::domain_to_unicode(org.split('.').next()?).0;
        Some(Self {
            ascii,
            unicode,
            org,
            label,
        })
    }
}

fn mailbox(raw: &str) -> Option<(String, Domain)> {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(raw);
    let (local, host) = raw.rsplit_once('@')?;
    if local.is_empty() || local.contains('@') || local.contains(char::is_whitespace) {
        return None;
    }
    Some((local.to_lowercase(), Domain::parse(host)?))
}

// Evaluate individual labels. A Latin suffix on a Greek or Cyrillic name
// is normal, as are Han characters mixed with Japanese kana.
fn mixed(label: &str) -> bool {
    use Script::*;
    let mut first = None;
    for c in label.chars() {
        let script = match c.script() {
            Common | Inherited | Unknown => continue,
            Hiragana | Katakana | Hangul | Bopomofo => Han,
            other => other,
        };
        if first.replace(script).is_some_and(|s| s != script) {
            return true;
        }
    }
    false
}

// Deliberately narrow visual substitutions. Never strip Latin diacritics
// or fold Turkish dotless i into ASCII i.
fn skeleton(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'а' | 'α' => 'a',
            'в' | 'β' => 'b',
            'с' | 'ϲ' => 'c',
            'ԁ' => 'd',
            'е' | 'ε' => 'e',
            'һ' | 'н' | 'η' => 'h',
            'і' | 'ι' => 'i',
            'ј' => 'j',
            'к' | 'κ' => 'k',
            'ӏ' | '1' => 'l',
            'м' | 'μ' => 'm',
            'о' | 'ο' | '0' => 'o',
            'р' | 'ρ' => 'p',
            'ѕ' => 's',
            'т' | 'τ' => 't',
            'υ' => 'u',
            'ν' => 'v',
            'х' | 'χ' => 'x',
            'у' | 'γ' => 'y',
            'ζ' => 'z',
            other => other,
        })
        .collect::<String>()
        .replace("rn", "m")
}

// Single-row Levenshtein on registrable labels only (DNS bounds their size).
fn near(a: &str, b: &str) -> bool {
    let n = a.chars().count();
    let m = b.chars().count();
    let limit = if n.min(m) >= 8 { 2 } else { 1 };
    if n.min(m) < 4 || n.abs_diff(m) > limit {
        return false;
    }
    let mut row: Vec<_> = (0..=m).collect();
    for (i, x) in a.chars().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, y) in b.chars().enumerate() {
            let above = row[j + 1];
            row[j + 1] = (diagonal + usize::from(x != y)).min(above.min(row[j]) + 1);
            diagonal = above;
        }
    }
    row[m] <= limit
}

fn clean(name: &str) -> String {
    name.chars()
        .filter(|c| {
            !matches!(c,
                '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' |
                '\u{2060}'..='\u{206f}' | '\u{feff}'
            )
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

static CLAIM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\w.+%'-]+@[\w-]+(?:\.[\w-]+)+").expect("constant email pattern")
});

use Code::*;
use Risk::*;

// Common Turkish spellings and their ASCII transliterations can coexist.
fn turkish_ascii(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'ğ' => 'g',
            'ş' => 's',
            'ı' => 'i',
            'ö' => 'o',
            'ü' => 'u',
            'ç' => 'c',
            other => other,
        })
        .collect()
}

fn compare(from: &Domain, target: &Domain, important: bool, out: &mut Verdict) {
    let a = &from.label;
    let b = &target.label;
    if from.org == target.org || b.chars().count() < 3 {
        return;
    }
    let visual = skeleton(a) == skeleton(b);
    let risk = if important { HighRisk } else { Caution };
    if visual && a != b {
        out.flag(
            Homograph,
            HighRisk,
            "The sender uses characters resembling a protected domain.",
        );
    } else if visual
        || ["login", "support", "secure", "verify", "account"]
            .iter()
            .any(|word| {
                a.strip_prefix(*word) == Some(b.as_str())
                    || a.strip_suffix(*word) == Some(b.as_str())
            })
        || a.split('-').any(|part| part == b)
        || from.unicode.split('.').any(|part| part == b)
    {
        out.flag(
            BrandLookalike,
            risk,
            "A protected name appears under a different organization.",
        );
    } else if near(a, b) && turkish_ascii(a) != turkish_ascii(b) {
        out.flag(
            SimilarDomain,
            risk,
            "The sender domain is spelled almost like a protected domain.",
        );
    } else {
        return;
    }
    if from.org.starts_with("xn--") {
        out.flag(
            PunycodeLookalike,
            risk,
            "An internationalized sender name resembles a protected domain.",
        );
    }
}

/// User domains are bare DNS names. A VIP name such as "CEO" is protected
/// when supplied by the caller. A job title alone cannot establish identity.
pub fn assess(sender: &Sender<'_>, contacts: &[Contact<'_>], user_domains: &[&str]) -> Verdict {
    let mut out = Verdict {
        risk: Safe,
        reasons: vec![],
    };
    let Some((local, from)) = mailbox(sender.from) else {
        out.flag(
            InvalidFrom,
            Caution,
            "The sender address could not be checked.",
        );
        return out;
    };
    let display = clean(sender.display_name);
    let same = |l: &str, d: &Domain| l == local && d.ascii == from.ascii;
    if CLAIM
        .find_iter(&display)
        .any(|m| mailbox(m.as_str()).is_some_and(|(l, d)| !same(&l, &d)))
    {
        out.flag(
            DisplayEmailMismatch,
            HighRisk,
            "The display name shows a different email address.",
        );
    }
    if from.unicode.split('.').any(mixed) {
        out.flag(
            MixedScript,
            HighRisk,
            "A sender domain label mixes writing systems.",
        );
        if from.ascii.split('.').any(|s| s.starts_with("xn--")) {
            out.flag(
                PunycodeLookalike,
                HighRisk,
                "An internationalized sender name mixes writing systems.",
            );
        }
    }
    let mut known = false;
    let mut same_name = false;
    let mut claimed = false;
    let mut vip = false;
    let mut targets = BTreeMap::new();
    for c in contacts {
        let Some((l, d)) = mailbox(c.address) else {
            continue;
        };
        known |= same(&l, &d);
        if !display.is_empty() && clean(c.name) == display {
            same_name |= same(&l, &d);
            claimed = true;
            vip |= c.vip;
        }
        targets.entry(d.org.clone()).or_insert((d, false)).1 |= c.vip;
    }
    if claimed && !same_name {
        if vip {
            out.flag(
                VipImpersonation,
                HighRisk,
                "The name matches a VIP but the address differs.",
            );
        } else {
            out.flag(
                ContactNameMismatch,
                Caution,
                "A saved contact uses this name with another address.",
            );
        }
    }
    for d in user_domains.iter().filter_map(|s| Domain::parse(s.trim())) {
        known |= d.org == from.org;
        targets.insert(d.org.clone(), (d, true));
    }
    // Only suppress fuzzy matches. Known senders can still redirect replies.
    if !known {
        for (d, important) in targets.into_values() {
            compare(&from, &d, important, &mut out)
        }
    }
    for (raw, reply) in sender
        .reply_to
        .iter()
        .map(|&s| (s, true))
        .chain(sender.return_path.map(|s| (s, false)))
    {
        if !reply && raw.trim() == "<>" {
            continue;
        }
        let Some((_, d)) = mailbox(raw) else {
            out.flag(
                InvalidDestination,
                Caution,
                "A reply or bounce address could not be checked.",
            );
            continue;
        };
        if d.org != from.org {
            if reply {
                out.flag(
                    ReplyToMismatch,
                    Caution,
                    "Replies go to another organization.",
                );
            } else {
                out.flag(
                    ReturnPathMismatch,
                    Caution,
                    "Bounces go to another organization, possibly a delivery service.",
                );
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIP: Contact<'static> = Contact {
        address: "boss@paypal.com",
        name: "CEO",
        vip: true,
    };
    const FRIEND: Contact<'static> = Contact {
        address: "friend@contoso.com",
        name: "Çağrı Öztürk",
        vip: false,
    };

    fn check(v: Verdict, risk: Risk, code: Code) {
        assert_eq!(v.risk, risk, "{v:?}");
        assert!(
            v.reasons
                .iter()
                .any(|r| r.code == code && !r.message.is_empty()),
            "{v:?}"
        );
    }

    fn domain(host: &str, protected: &str) -> Verdict {
        assess(
            &Sender {
                from: &format!("a@{host}"),
                ..Default::default()
            },
            &[],
            &[protected],
        )
    }

    macro_rules! safe_domains {
        ($($name:ident: $host:literal, $target:literal;)*) => {$(
            #[test] fn $name(){
                let v=domain($host,$target);
                assert_eq!(v.risk,Safe,"{v:?}");
                assert!(v.reasons.is_empty());
            }
        )*}
    }
    safe_domains! {
        soft_g:"dağlar.com.tr","daglar.com.tr";
        cedilla_s:"şeker.tr","seker.tr";
        dotless_i:"ışık.com","isik.com";
        umlaut_o:"köprü.tr","kopru.tr";
        umlaut_u:"güneş.tr","gunes.tr";
        cedilla_c:"çiçek.com","cicek.com";
        all_turkish:"şöğüçı.com.tr","paypal.com";
        encoded_turkish:"xn--7ca3as3ludtm.com.tr","paypal.com";
        idn_equivalence:"xn--ar-3ia9t9c.com.tr","çağrı.com.tr";
        german:"xn--bcher-kva.de","paypal.com";
        russian:"пример.com","paypal.com";
        greek:"παράδειγμα.com","paypal.com";
        japanese:"日本かな.jp","paypal.com";
        suffix_case:"Mail.PayPal.COM.","paypal.com";
        short_labels:"abc.net","abd.net";
        distant:"backpack.net","paypal.com";
        own_subdomain:"staff.shop.example.co.uk","example.co.uk";
    }

    macro_rules! attacks {
        ($($name:ident: $host:literal, $target:literal, $code:ident;)*) => {$(
            #[test] fn $name(){check(domain($host,$target),HighRisk,$code);}
        )*}
    }
    attacks! {
        cyrillic_a:"pаypal.com","paypal.com",Homograph;
        mixed_unknown:"abсde.net","paypal.com",MixedScript;
        greek_omicron:"gοogle.com","google.com",Homograph;
        mixed_subdomain:"gοogle.example.net","paypal.com",MixedScript;
        encoded_greek:"xn--gogle-rce.com","google.com",PunycodeLookalike;
        encoded_russian:"xn--pypal-4ve.com","paypal.com",MixedScript;
        whole_script:"раураӏ.com","paypal.com",Homograph;
        encoded_whole:"xn--80aa0cbo65f.com","paypal.com",PunycodeLookalike;
        digit:"paypa1.com","paypal.com",Homograph;
        digraph:"rnicrosoft.com","microsoft.com",Homograph;
        insertion:"payypal.com","paypal.com",SimilarDomain;
        deletion:"paypl.com","paypal.com",SimilarDomain;
        substitution:"paypol.com","paypal.com",SimilarDomain;
        two_edits:"microsfot.com","microsoft.com",SimilarDomain;
        changed_suffix:"paypal.net","paypal.com",BrandLookalike;
        embedded:"secure.paypal.com.evil.net","paypal.com",BrandLookalike;
        concatenated:"paypalverify.net","paypal.com",BrandLookalike;
        hyphen:"paypal-login.net","paypal.com",BrandLookalike;
        protected_cc:"contoso-login.com.tr","contoso.com.tr",BrandLookalike;
    }

    fn named(from: &str, display_name: &str) -> Verdict {
        assess(
            &Sender {
                from,
                display_name,
                ..Default::default()
            },
            &[VIP, FRIEND],
            &[],
        )
    }
    #[test]
    fn vip_title() {
        check(
            named("attacker@evil.tld", "CEO"),
            HighRisk,
            VipImpersonation,
        )
    }
    #[test]
    fn vip_same_domain() {
        check(
            named("other@paypal.com", " ceo "),
            HighRisk,
            VipImpersonation,
        )
    }
    #[test]
    fn vip_invisible() {
        check(
            named("other@evil.net", "C\u{200b}EO"),
            HighRisk,
            VipImpersonation,
        )
    }
    #[test]
    fn vip_exact() {
        assert_eq!(named("Boss@PAYPAL.com", "CEO").risk, Safe)
    }
    #[test]
    fn vip_typo() {
        check(named("x@paypol.com", ""), HighRisk, SimilarDomain)
    }
    #[test]
    fn ordinary_typo() {
        check(named("x@contosoa.com", ""), Caution, SimilarDomain)
    }
    #[test]
    fn ordinary_name() {
        check(
            named("x@other.net", "Çağrı Öztürk"),
            Caution,
            ContactNameMismatch,
        )
    }
    #[test]
    fn real_name() {
        assert_eq!(named("friend@contoso.com", "Çağrı Öztürk").risk, Safe)
    }
    #[test]
    fn claimed_address() {
        check(
            named("attacker@evil.tld", "CEO <boss@paypal.com>"),
            HighRisk,
            DisplayEmailMismatch,
        )
    }
    #[test]
    fn different_local() {
        check(
            named("joe@example.com", "boss@example.com"),
            HighRisk,
            DisplayEmailMismatch,
        )
    }
    #[test]
    fn second_claim() {
        check(
            named("joe@example.com", "joe@example.com (boss@example.com)"),
            HighRisk,
            DisplayEmailMismatch,
        )
    }
    #[test]
    fn true_claim() {
        assert_eq!(
            named("a@çağrı.com.tr", "A <a@xn--ar-3ia9t9c.com.tr>").risk,
            Safe
        )
    }
    #[test]
    fn invalid() {
        check(named("not an address", ""), Caution, InvalidFrom)
    }

    fn routes(from: &str, reply_to: &[&str], return_path: Option<&str>) -> Verdict {
        assess(
            &Sender {
                from,
                reply_to,
                return_path,
                ..Default::default()
            },
            &[],
            &[],
        )
    }
    #[test]
    fn same_org() {
        assert_eq!(
            routes(
                "x@mail.shop.com.tr",
                &["r@shop.com.tr"],
                Some("<b@mx.shop.com.tr>")
            )
            .risk,
            Safe
        )
    }
    #[test]
    fn second_reply() {
        check(
            routes("x@a.co.uk", &["r@a.co.uk", "r@b.co.uk"], None),
            Caution,
            ReplyToMismatch,
        )
    }
    #[test]
    fn private_suffix() {
        check(
            routes("a@one.github.io", &["b@two.github.io"], None),
            Caution,
            ReplyToMismatch,
        )
    }
    #[test]
    fn bounce() {
        check(
            routes("x@a.com", &[], Some("<b@service.com>")),
            Caution,
            ReturnPathMismatch,
        )
    }
    #[test]
    fn null_reverse_path() {
        assert_eq!(routes("x@a.com", &[], Some("<>")).risk, Safe)
    }
    #[test]
    fn bad_reply() {
        check(
            routes("x@a.com", &["broken"], None),
            Caution,
            InvalidDestination,
        )
    }
    #[test]
    fn trusted_redirect() {
        check(
            assess(
                &Sender {
                    from: VIP.address,
                    reply_to: &["a@evil.net"],
                    ..Default::default()
                },
                &[VIP],
                &[],
            ),
            Caution,
            ReplyToMismatch,
        )
    }
    #[test]
    fn cumulative() {
        let v = routes(
            "x@pаypal.com",
            &["a@evil.com", "b@evil.net"],
            Some("b@other.net"),
        );
        assert_eq!(v.risk, HighRisk);
        for code in [MixedScript, ReplyToMismatch, ReturnPathMismatch] {
            assert_eq!(v.reasons.iter().filter(|r| r.code == code).count(), 1);
        }
    }
    #[test]
    fn wire_format() {
        assert_eq!(serde_json::to_string(&Safe).unwrap(), r#""safe""#);
        assert_eq!(serde_json::to_string(&Caution).unwrap(), r#""caution""#);
        let v = serde_json::to_value(named("a@other.net", "CEO")).unwrap();
        assert_eq!(v["risk"], "high_risk");
        assert_eq!(v["reasons"][0]["code"], "vip_impersonation");
    }
}
