//! Local, conservative subset of RFC 2369 and RFC 8058. Supply every occurrence
//! of each field, already unfolded by the mail parser. Never log bearer URLs.
//! No DNS, requests or mail delivery here. A caller acting on a recommendation
//! still needs user consent and connect-time address checks via safe_fetch.

use std::collections::BTreeMap;

pub const ONE_CLICK_FORM: &str = "List-Unsubscribe=One-Click";

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct VerifiedLink<'a>(&'a str);

impl<'a> VerifiedLink<'a> {
    pub fn url(self) -> &'a str {
        self.0
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Target<'a> {
    OneClick(VerifiedLink<'a>),
    Mailto(&'a str),
    ManualHttps(&'a str),
}

fn domain(name: &str) -> bool {
    name.len() <= 253
        && name.contains('.')
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

// DNS names only. An alphabetic TLD also excludes noncanonical IPv4 forms
// (integer, octal, hexadecimal and shortened addresses).
fn allowed_host(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let tld = name.rsplit('.').next().unwrap_or_default();
    domain(&name)
        && tld.len() >= 2
        && tld.bytes().all(|b| b.is_ascii_alphabetic())
        && !matches!(
            tld,
            "localhost"
                | "local"
                | "internal"
                | "lan"
                | "home"
                | "corp"
                | "arpa"
                | "onion"
                | "invalid"
        )
        && !["nip.io", "sslip.io", "localtest.me", "lvh.me"]
            .iter()
            .any(|suffix| {
                name == *suffix
                    || name
                        .strip_suffix(suffix)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
}

fn mailbox(address: &str) -> bool {
    let Some((local, host)) = address.split_once('@') else {
        return false;
    };
    address.len() <= 254
        && local.len() <= 64
        && local.split('.').all(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_+-~".contains(&b))
        })
        && allowed_host(host)
}

fn valid_uri(uri: &str) -> bool {
    let mut bytes = uri.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let (Some(a), Some(b)) = (bytes.next(), bytes.next()) else {
                return false;
            };
            let (Some(hi), Some(lo)) = ((a as char).to_digit(16), (b as char).to_digit(16)) else {
                return false;
            };
            if ((hi * 16 + lo) as u8).is_ascii_control() {
                return false;
            }
        } else if !b.is_ascii_alphanumeric() && !b"-._~:/?@!$&'()*+,;=".contains(&b) {
            return false;
        }
    }
    true
}

fn valid_mailto(rest: &str) -> bool {
    let Some((address, query)) = rest.split_once('?') else {
        return mailbox(rest);
    };
    let mut seen = Vec::new();
    mailbox(address)
        && query.split('&').all(|pair| {
            let Some((key, _)) = pair.split_once('=') else {
                return false;
            };
            let key = key.to_ascii_lowercase();
            if !matches!(key.as_str(), "subject" | "body") || seen.contains(&key) {
                return false;
            }
            seen.push(key);
            true
        })
}

// Skip whitespace and balanced RFC comments outside angle brackets.
fn skip_comments(mut s: &str) -> Option<&str> {
    loop {
        s = s.trim_start_matches([' ', '\t']);
        if !s.starts_with('(') {
            return Some(s);
        }
        let mut depth = 0;
        let mut chars = s.chars();
        loop {
            match chars.next()? {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                '\\' => {
                    chars.next()?;
                }
                _ => (),
            }
        }
        s = chars.as_str();
    }
}

/// Pass true only for a verified DKIM signature covering both unsubscribe
/// fields. Untrusted advertisements can yield manual targets only. Reject
/// ambiguous fields and malformed alternatives as a unit.
pub fn parse<'a>(
    unsubscribe: &[&'a str],
    post: &[&str],
    dkim_covers_both: bool,
) -> Option<Target<'a>> {
    let [value] = unsubscribe else { return None };
    if value.len() > 8192 || value.bytes().any(|b| b.is_ascii_control() && b != b'\t') {
        return None;
    }
    let advertised = match post {
        [] => false,
        [v] if v
            .trim_matches([' ', '\t'])
            .eq_ignore_ascii_case(ONE_CLICK_FORM) =>
        {
            true
        }
        _ => return None,
    };
    let mut rest = *value;
    let mut mail = None;
    let mut https = None;
    loop {
        let (uri, tail) = skip_comments(rest)?.strip_prefix('<')?.split_once('>')?;
        if !valid_uri(uri) {
            return None;
        }
        let (scheme, path) = uri.split_once(':')?;
        if scheme.eq_ignore_ascii_case("https") {
            let authority = path.strip_prefix("//")?.split(['/', '?']).next()?;
            if !allowed_host(authority.strip_suffix(":443").unwrap_or(authority))
                || (advertised && https.is_some())
            {
                return None;
            }
            https.get_or_insert(uri);
        } else if scheme.eq_ignore_ascii_case("mailto") && valid_mailto(path) {
            mail.get_or_insert(uri);
        } else {
            return None;
        }
        let tail = skip_comments(tail)?;
        if tail.is_empty() {
            break;
        }
        rest = tail.strip_prefix(',')?;
    }
    if advertised {
        let url = https?;
        if dkim_covers_both {
            return Some(Target::OneClick(VerifiedLink(url)));
        }
    }
    mail.map(Target::Mailto)
        .or_else(|| https.map(Target::ManualHttps))
}

/// One observation per distinct message in a single mailbox. Use local delivery
/// times and a bare sender mailbox. A reply counts as read.
pub struct Message<'a> {
    pub sender: &'a str,
    pub list_id: Option<&'a str>,
    pub received_at: i64,
    pub unread: bool,
    pub replied: bool,
    pub target: Option<Target<'a>>,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Group {
    List(String),
    Sender(String),
}

fn group(message: &Message<'_>) -> Option<Group> {
    let Some(raw) = message.list_id else {
        return mailbox(message.sender).then(|| Group::Sender(message.sender.to_ascii_lowercase()));
    };
    if raw.len() > 998 || raw.chars().any(char::is_control) {
        return None;
    }
    let (phrase, id) = raw.trim().strip_suffix('>')?.split_once('<')?;
    (!phrase.contains('>') && domain(id)).then(|| Group::List(id.to_ascii_lowercase()))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Recommendation {
    Keep,
    QuietBundle,
    ReviewBulkUnsubscribe,
}

pub struct Summary<'a> {
    pub group: Group,
    pub count: usize,
    pub mean_interval_seconds: Option<f64>,
    pub unread_ratio: f64,
    /// 0 to 100, weighting reads at 75% and replies at 25%.
    pub engagement: f64,
    pub recommendation: Recommendation,
    /// Only populated for bulk review. Never reuse a stale token.
    pub one_click: Option<&'a str>,
}

/// Group aliases by List-Id. Missing IDs fall back to sender for quiet routing
/// only. Ignore malformed IDs. Require sustained traffic across three weeks
/// for bulk review and veto it on any reply or ambiguous newest message.
pub fn classify<'a>(messages: &[Message<'a>]) -> Vec<Summary<'a>> {
    let mut groups = BTreeMap::<Group, Vec<_>>::new();
    for m in messages {
        if let Some(key) = group(m) {
            groups.entry(key).or_default().push(m);
        }
    }
    const DAY: f64 = 86400.;
    groups
        .into_iter()
        .map(|(group, mut items)| {
            items.sort_unstable_by_key(|m| m.received_at);
            let count = items.len();
            let newest = items[count - 1];
            let span = newest.received_at.abs_diff(items[0].received_at) as f64;
            let mean_interval_seconds = (count > 1).then(|| span / (count - 1) as f64);
            let unread_ratio =
                items.iter().filter(|m| m.unread && !m.replied).count() as f64 / count as f64;
            let replies = items.iter().filter(|m| m.replied).count();
            let engagement = 75. * (1. - unread_ratio) + 25. * replies as f64 / count as f64;
            // Count deliveries at least a day apart so a burst cannot supply
            // all the evidence for recurring traffic.
            let mut last = items[0].received_at;
            let mut spaced = 1;
            for item in &items[1..] {
                if item.received_at.abs_diff(last) >= 86400 {
                    spaced += 1;
                    last = item.received_at;
                }
            }
            let recurring = spaced >= 3
                && span >= 7. * DAY
                && mean_interval_seconds.is_some_and(|s| s <= 45. * DAY)
                && items
                    .windows(2)
                    .all(|p| p[1].received_at.abs_diff(p[0].received_at) <= 90 * 86400);
            let quiet = recurring && replies == 0 && unread_ratio >= 0.6 && engagement <= 30.;
            let mut one_click = None;
            if quiet
                && spaced >= 5
                && span >= 21. * DAY
                && unread_ratio >= 0.8
                && engagement <= 15.
                && matches!(group, Group::List(_))
                && items[count - 2].received_at != newest.received_at
            {
                if let Some(Target::OneClick(url)) = newest.target {
                    one_click = Some(url.url())
                }
            }
            let recommendation = if one_click.is_some() {
                Recommendation::ReviewBulkUnsubscribe
            } else if quiet {
                Recommendation::QuietBundle
            } else {
                Recommendation::Keep
            };
            Summary {
                group,
                count,
                mean_interval_seconds,
                unread_ratio,
                engagement,
                recommendation,
                one_click,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use Recommendation::*;
    const HTTPS: &str = "<https://news.example.org/off?id=a%2Fb>";
    const MAIL: &str = "<mailto:leave+42@example.org?subject=stop%20now>";
    const POST: &[&str] = &[ONE_CLICK_FORM];

    #[test]
    fn verified_post() {
        assert!(
            matches!(parse(&[HTTPS],POST,true),Some(Target::OneClick(link)) if link.url()==&HTTPS[1..HTTPS.len()-1])
        );
    }
    #[test]
    fn unverified_manual_only() {
        assert!(matches!(
            parse(&[HTTPS], POST, false),
            Some(Target::ManualHttps(_))
        ));
    }
    #[test]
    fn no_post_manual_only() {
        assert!(matches!(
            parse(&[HTTPS], &[], true),
            Some(Target::ManualHttps(_))
        ));
    }
    #[test]
    fn preference_in_either_order() {
        for s in [format!("{MAIL}, {HTTPS}"), format!("{HTTPS}, {MAIL}")] {
            assert!(matches!(
                parse(&[&s], POST, true),
                Some(Target::OneClick(_))
            ));
            for (post, verified) in [(POST, false), (&[][..], true)] {
                assert!(
                    matches!(parse(&[&s],post,verified),Some(Target::Mailto(m)) if m==&MAIL[1..MAIL.len()-1])
                );
            }
        }
    }
    #[test]
    fn comments_and_case() {
        assert!(matches!(
            parse(
                &["(a (b) c) <HTTPS://News.Example.org:443/a,b> (end)"],
                &[" list-unsubscribe=one-click\t"],
                true
            ),
            Some(Target::OneClick(_))
        ));
    }
    #[test]
    fn duplicate_fields() {
        assert!(parse(&[HTTPS, HTTPS], POST, true).is_none());
        assert!(parse(&[HTTPS], &[ONE_CLICK_FORM, ONE_CLICK_FORM], true).is_none());
    }
    #[test]
    fn malformed_post() {
        for v in [
            "",
            "One-Click",
            "List-Unsubscribe=One-Click; x",
            "List-Unsubscribe=One-Click\r\n",
        ] {
            assert!(parse(&[HTTPS], &[v], true).is_none());
        }
    }
    #[test]
    fn requires_exactly_one_https_for_post() {
        assert!(parse(&[MAIL], POST, true).is_none());
        assert!(parse(&[&format!("{HTTPS},{HTTPS}")], POST, true).is_none());
    }
    #[test]
    fn missing_field() {
        assert!(parse(&[], POST, true).is_none());
    }
    #[test]
    fn oversized_field() {
        assert!(parse(
            &[&format!("<https://example.org/{}>", "a".repeat(8192))],
            POST,
            true
        )
        .is_none());
    }
    #[test]
    fn malformed_structure() {
        for s in [
            "",
            "mailto:a@example.org",
            "<>",
            "<mailto:a@example.org",
            "(bad",
            &format!("{MAIL},"),
            &format!("{MAIL}{HTTPS}"),
            &format!("{MAIL}\r\nBcc: x"),
            &format!("{MAIL} (bad"),
        ] {
            assert!(parse(&[s], &[], false).is_none());
        }
    }

    macro_rules! reject {
        ($name:ident,$($uri:literal),+) => {
            #[test]
            fn $name() {
                for uri in [$($uri),+] {
                    let s=format!("<{uri}>");
                    assert!(parse(&[&s],&[],false).is_none(),"{uri}");
                    assert!(parse(&[&format!("{HTTPS},{s}")],POST,true).is_none());
                }
            }
        }
    }
    reject!(
        insecure,
        "http://example.org",
        "javascript:alert(1)",
        "data:text/plain,x"
    );
    reject!(
        loopback,
        "https://127.0.0.1",
        "https://[::1]",
        "https://localhost",
        "https://a.localhost."
    );
    reject!(
        private_ipv4,
        "https://10.1.2.3",
        "https://172.16.1.1",
        "https://192.168.0.1"
    );
    reject!(
        metadata,
        "https://169.254.169.254/latest",
        "https://metadata.google.internal"
    );
    reject!(
        ipv6,
        "https://[fc00::1]",
        "https://[fe80::1]",
        "https://[::ffff:127.0.0.1]"
    );
    reject!(
        numeric_hosts,
        "https://2130706433",
        "https://127.1",
        "https://0177.0.0.1",
        "https://0x7f000001",
        "https://127.0.0.0x1"
    );
    reject!(
        local_names,
        "https://printer",
        "https://printer.local",
        "https://x.home.arpa",
        "https://127.0.0.1.nip.io"
    );
    reject!(
        credentials,
        "https://user@example.org",
        "https://example.org@localhost",
        "https://@example.org"
    );
    reject!(
        ports,
        "https://example.org:80",
        "https://example.org:8443",
        "https://example.org:"
    );
    reject!(
        host_syntax,
        "https:///example.org",
        "https://.example.org",
        "https://a..org",
        "https://-bad.org",
        "https://%31%32%37.1"
    );
    reject!(
        confusing_paths,
        "https://example.org\\evil",
        "https://example.org/a b",
        "https://example.org/#token"
    );
    reject!(
        escapes,
        "https://example.org/%",
        "https://example.org/%XZ",
        "https://example.org/%00"
    );
    reject!(
        mail_injection,
        "mailto:a@example.org?bcc=x@example.org",
        "mailto:a@example.org?subject=a%0D%0ABcc:x",
        "mailto:a@example.org?body=x&body=y"
    );
    reject!(
        multiple_recipients,
        "mailto:a@example.org,b@example.org",
        "mailto:a@example.org?to=b@example.org"
    );
    reject!(
        mail_syntax,
        "mailto:@example.org",
        "mailto:a@localhost",
        "mailto:a..b@example.org",
        "mailto://a@example.org",
        "mailto:a@b@example.org"
    );

    fn history() -> Vec<Message<'static>> {
        (0..5)
            .map(|i| Message {
                sender: "news@example.org",
                list_id: Some("Weekly <news.example.org>"),
                received_at: i * 7 * 86400,
                unread: true,
                replied: false,
                target: parse(&[HTTPS], POST, true),
            })
            .collect()
    }
    fn summary(items: &[Message<'static>]) -> Summary<'static> {
        let mut groups = classify(items);
        assert_eq!(groups.len(), 1);
        groups.pop().unwrap()
    }
    #[test]
    fn weekly_bulk_review() {
        let s = summary(&history());
        assert_eq!(s.count, 5);
        assert_eq!(s.mean_interval_seconds, Some(604800.));
        assert_eq!(s.unread_ratio, 1.);
        assert_eq!(s.engagement, 0.);
        assert_eq!(s.recommendation, ReviewBulkUnsubscribe);
        assert!(s.one_click.is_some());
    }
    #[test]
    fn list_aliases() {
        let mut m = history();
        m[0].sender = "new@example.org";
        m[0].list_id = Some("<NEWS.example.org>");
        assert_eq!(summary(&m).group, Group::List("news.example.org".into()));
    }
    #[test]
    fn distinct_lists_same_sender() {
        let mut m = history();
        m[0].list_id = Some("<other.example.org>");
        assert_eq!(classify(&m).len(), 2);
    }
    #[test]
    fn malformed_id_ignored() {
        let mut m = history();
        for bad in [
            "<bad>",
            "<a.example.org><b.example.org>",
            "<a.example.org>\n",
            "",
        ] {
            m[0].list_id = Some(bad);
            assert_eq!(summary(&m).count, 4);
        }
    }
    #[test]
    fn sender_fallback_quiet_only() {
        let mut m = history();
        for item in &mut m {
            item.list_id = None
        }
        m[0].sender = "NEWS@example.org";
        assert_eq!(summary(&m).recommendation, QuietBundle);
        m[0].sender = "other@example.org";
        assert_eq!(classify(&m).len(), 2);
    }
    #[test]
    fn stale_token_never_used() {
        let mut m = history();
        m[4].target = None;
        m.reverse();
        let s = summary(&m);
        assert_eq!(s.recommendation, QuietBundle);
        assert!(s.one_click.is_none());
    }
    #[test]
    fn tied_latest_quiet_only() {
        let mut m = history();
        m[3].received_at = m[4].received_at;
        assert_eq!(summary(&m).recommendation, QuietBundle);
    }
    #[test]
    fn replies_veto_routing() {
        let mut m = history();
        m[1].replied = true;
        let s = summary(&m);
        assert_eq!(s.unread_ratio, 0.8);
        assert!((s.engagement - 20.).abs() < 1e-8);
        assert_eq!(s.recommendation, Keep);
    }
    #[test]
    fn read_thresholds() {
        let mut m = history();
        for (i, want) in [ReviewBulkUnsubscribe, QuietBundle, Keep]
            .into_iter()
            .enumerate()
        {
            m[i].unread = false;
            assert_eq!(summary(&m).recommendation, want);
        }
    }
    #[test]
    fn single_message() {
        let s = summary(&history()[..1]);
        assert_eq!(s.mean_interval_seconds, None);
        assert_eq!(s.recommendation, Keep);
    }
    #[test]
    fn burst_is_not_recurring() {
        let mut m = history();
        for item in &mut m {
            item.received_at /= 100
        }
        assert_eq!(summary(&m).recommendation, Keep);
    }
    #[test]
    fn long_gap() {
        let mut m = history();
        m[4].received_at += 90 * 86400;
        assert_eq!(summary(&m).recommendation, Keep);
        m[0].received_at = i64::MIN;
        m[4].received_at = i64::MAX;
        assert_eq!(summary(&m).recommendation, Keep);
    }

    #[test]
    fn isolated_delivery_then_burst() {
        let mut m = history();
        for (i, item) in m.iter_mut().enumerate().skip(1) {
            item.received_at = 28 * 86400 + i as i64;
        }
        assert_eq!(summary(&m).recommendation, Keep);
    }
    #[test]
    fn manual_targets_never_qualify_for_bulk() {
        let mut m = history();
        for header in [MAIL, HTTPS] {
            m[4].target = parse(&[header], &[], false);
            assert_eq!(summary(&m).recommendation, QuietBundle);
        }
    }
}
