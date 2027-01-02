//! Local rules for plain-text mail. No model, I/O, wall clock or global state.
//! Pass messages oldest first. Dates are source hints, never guesses about
//! ambiguous numeric formats, time zones or the year meant by "Friday".

#[derive(Debug, Clone, Copy)]
pub struct Message<'a> {
    pub from: &'a str,
    pub subject: &'a str,
    pub body: &'a str,
    pub outgoing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionKind {
    Request,
    Commitment,
    Task,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Action {
    pub message_index: usize,
    pub kind: ActionKind,
    pub text: String,
    pub due_hint: Option<String>,
    /// Rule strength on a 0..=100 scale, not a calibrated probability.
    pub confidence: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BillingKind {
    Invoice,
    Renewal,
    TrialEnding,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Amount {
    pub currency: &'static str,
    pub minor_units: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Billing {
    pub message_index: usize,
    pub kind: BillingKind,
    pub vendor: Option<String>,
    pub amounts: Vec<Amount>,
    pub date_hint: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ThreadIntel {
    pub actions: Vec<Action>,
    pub billing: Vec<Billing>,
    pub urgency: u8,
    pub reply_needed: bool,
    pub truncated: bool,
}

fn fold(s: &str) -> String {
    s.to_lowercase()
        .replace('\u{307}', "")
        .replace('ı', "i")
        .replace('ş', "s")
        .replace('ğ', "g")
        .replace('ü', "u")
        .replace('ö', "o")
        .replace('ç', "c")
}

fn vendor(from: &str) -> Option<String> {
    let domain = from
        .rsplit_once('@')?
        .1
        .split(['>', ' ', ';', ','])
        .next()?
        .trim_end_matches('.');
    if domain.len() > 253
        || !domain.contains('.')
        || !domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return None;
    }
    for (suffix, name) in [
        ("amazonaws.com", "AWS"),
        ("aws.amazon.com", "AWS"),
        ("amazon.com", "Amazon"),
        ("google.com", "Google"),
        ("microsoft.com", "Microsoft"),
        ("office.com", "Microsoft"),
        ("netflix.com", "Netflix"),
        ("spotify.com", "Spotify"),
        ("apple.com", "Apple"),
        ("github.com", "GitHub"),
        ("openai.com", "OpenAI"),
        ("stripe.com", "Stripe"),
        ("turkcell.com.tr", "Turkcell"),
        ("turktelekom.com.tr", "Türk Telekom"),
    ] {
        if domain == suffix
            || domain
                .strip_suffix(suffix)
                .is_some_and(|p| p.ends_with('.'))
        {
            return Some(name.into());
        }
    }
    Some(
        domain
            .trim_start_matches("billing.")
            .trim_start_matches("mail.")
            .into(),
    )
}

fn amount(raw: &str, currency: &'static str) -> Option<Amount> {
    // Last separator followed by one or two digits is decimal. Validate
    // all thousands groups so malformed numbers never become larger bills.
    let (whole, fraction) = match raw.rsplit_once(['.', ',']) {
        Some((a, b)) if b.len() <= 2 => {
            if b.is_empty() || a.contains(&raw[a.len()..a.len() + 1]) {
                return None;
            }
            (
                a,
                b.parse::<u64>().ok()? * if b.len() == 1 { 10 } else { 1 },
            )
        }
        _ => (raw, 0),
    };
    if whole.contains('.') && whole.contains(',') {
        return None;
    }
    let mut units = 0u64;
    for (i, g) in whole.split(['.', ',']).enumerate() {
        if g.is_empty()
            || (i > 0 && g.len() != 3)
            || (i == 0 && g.len() > 3 && g.len() != whole.len())
        {
            return None;
        }
        for b in g.bytes() {
            units = units.checked_mul(10)?.checked_add((b - b'0') as u64)?;
        }
    }
    Some(Amount {
        currency,
        minor_units: units.checked_mul(100)?.checked_add(fraction)?,
    })
}

fn amounts(s: &str) -> Vec<Amount> {
    let mut buf = String::new();
    let mut digit = false;
    for c in s.chars() {
        let numeric = c.is_ascii_digit() || matches!(c, ',' | '.');
        if numeric != digit {
            buf.push(' ')
        }
        digit = numeric;
        match c {
            '₺' => buf.push_str(" try "),
            '$' => buf.push_str(" usd "),
            '€' => buf.push_str(" eur "),
            '£' => buf.push_str(" gbp "),
            _ => buf.push(c),
        }
    }
    let parts: Vec<_> = buf.split_whitespace().collect();
    let mut result = Vec::new();
    for (i, pair) in parts.windows(2).enumerate() {
        let (code, n) = if pair[0].starts_with(|c: char| c.is_ascii_digit()) {
            // In "Invoice 123 USD 9.99" the first number is an identifier.
            if parts
                .get(i + 2)
                .is_some_and(|next| next.starts_with(|c: char| c.is_ascii_digit()))
            {
                continue;
            }
            (pair[1], pair[0])
        } else {
            (pair[0], pair[1])
        };
        let currency = match code.trim_matches([':', ';', '(', ')']) {
            "try" | "tl" => "TRY",
            "usd" => "USD",
            "eur" => "EUR",
            "gbp" => "GBP",
            _ => continue,
        };
        let n = n.trim_end_matches(['.', ',']);
        if n.starts_with(|c: char| c.is_ascii_digit())
            && n.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b','))
        {
            if let Some(a) = amount(n, currency) {
                if !result.contains(&a) {
                    result.push(a)
                }
                if result.len() == 16 {
                    break;
                }
            }
        }
    }
    result
}

// Keep both DD/MM and MM/DD as written. Reject grouped currency values,
// version strings and mixed separators before treating them as dates.
fn numeric_date(s: &str) -> bool {
    if s.len() > 10 {
        return false;
    }
    let Some(separator) = s.chars().find(|c| matches!(c, '.' | '/' | '-')) else {
        return false;
    };
    let mut parts = s.split(separator);
    let (Some(a), Some(b)) = (parts.next(), parts.next()) else {
        return false;
    };
    let c = parts.next();
    if parts.next().is_some()
        || !s
            .bytes()
            .all(|x| x.is_ascii_digit() || x == separator as u8)
    {
        return false;
    }
    let day = |v: &str| v.len() <= 2 && v.parse::<u8>().is_ok_and(|n| (1..=31).contains(&n));
    let month = |v: &str| v.len() <= 2 && v.parse::<u8>().is_ok_and(|n| (1..=12).contains(&n));
    match c {
        Some(d) if a.len() == 4 => month(b) && day(d),
        Some(y) if !matches!(y.len(), 2 | 4) => false,
        None if separator != '/' => false,
        _ => (day(a) && month(b)) || (month(a) && day(b)),
    }
}

fn date_hint(s: &str) -> Option<String> {
    const DAYS:&str=" today tomorrow tonight eod monday tuesday wednesday thursday friday saturday sunday bugun yarin pazartesi sali carsamba persembe cuma cumartesi pazar ";
    const MONTHS:&str=" january february march april may june july august september october november december jan feb mar apr jun jul aug sep oct nov dec ocak subat mart nisan mayis haziran temmuz agustos eylul ekim kasim aralik ";
    let words: Vec<_> = s
        .split_whitespace()
        .map(|w| {
            w.trim_matches(['.', ',', ';', ':', '!', '?', '(', ')'])
                .split(['\'', '’'])
                .next()
                .unwrap()
        })
        .collect();
    let number = |w: &str| w.len() <= 4 && !w.is_empty() && w.bytes().all(|b| b.is_ascii_digit());
    let mut fallback = None;
    for (i, w) in words.iter().enumerate() {
        let key = fold(w);
        let next = words.get(i + 1).copied().unwrap_or("");
        let prev = i.checked_sub(1).map_or("", |j| words[j]);
        let mut range = i..i + 1;
        if DAYS.contains(&format!(" {key} ")) {
            if fold(prev) == "next" {
                range.start -= 1
            }
        } else if MONTHS.contains(&format!(" {key} ")) {
            if number(prev) {
                range.start -= 1
            } else if number(next) {
                range.end += 1
            } else {
                continue;
            }
            if words
                .get(range.end)
                .is_some_and(|y| y.len() == 4 && number(y))
            {
                range.end += 1
            }
        } else if number(w)
            && matches!(
                fold(next).as_str(),
                "day" | "days" | "gun" | "hours" | "saat"
            )
        {
            range.end += 1;
            if fold(prev) == "in" {
                range.start -= 1
            }
        } else {
            if !numeric_date(w) {
                continue;
            }
        }
        let hint = words[range].join(" ");
        if matches!(
            fold(prev).as_str(),
            "by" | "due" | "on" | "tarihi" | "kadar"
        ) || fold(next) == "kadar"
        {
            return Some(hint);
        }
        fallback = Some(hint);
    }
    fallback
}

fn classify(p: &str) -> Option<(ActionKind, u8)> {
    use ActionKind::*;
    let has = |patterns: &[&str]| patterns.iter().any(|s| p.contains(s));
    if has(&[
        " no action required ",
        " no reply needed ",
        " do not reply ",
        " please note ",
        " please be aware ",
        " please ignore ",
        " gerek yok ",
        " yanitlamayin ",
        " dikkate almayin ",
    ]) {
        return None;
    }
    if has(&[
        " action item:",
        " action items:",
        " yapilacak:",
        " to do:",
        " todo:",
    ]) {
        return Some((Task, 98));
    }
    if has(&[
        " can you ",
        " could you ",
        " would you please ",
        " will you ",
        " misin ",
        " musun ",
        " misiniz ",
        " musunuz ",
    ]) {
        return Some((Request, 94));
    }
    if has(&[
        " please ",
        " kindly ",
        " lutfen ",
        " rica ederim ",
        " rica ediyoruz ",
    ]) {
        return Some((Request, 88));
    }
    if has(&[
        " i will ",
        " i'll ",
        " we will ",
        " we'll ",
        " i can send ",
        " i promise to ",
        " gonderecegim ",
        " yollayacagim ",
        " iletecegim ",
        " onaylayacagim ",
        " tamamlayacagim ",
        " paylasacagim ",
        " inceleyecegim ",
        " yapacagim ",
        " donecegim ",
        " gonderecegiz ",
        " paylasacagiz ",
    ]) && !has(&[
        " will not ",
        " will be out ",
        " will be away ",
        " will be back ",
        " will be on vacation ",
    ]) {
        return Some((Commitment, 90));
    }
    None
}

fn visible(body: &str) -> impl Iterator<Item = &str> {
    body.lines()
        .map(str::trim)
        .take_while(|line| {
            let l = fold(&line[..line.floor_char_boundary(256)]);
            !(l == "--"
                || l.contains("-----original message")
                || l.contains("-----orijinal ileti")
                || l.starts_with("from:")
                || l.starts_with("kimden:")
                || l.ends_with("wrote:")
                || l.ends_with("yazdi:"))
        })
        .filter(|l| !l.starts_with('>'))
}

fn sentences(line: &str) -> impl Iterator<Item = &str> {
    let mut rest = line;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let end = rest
            .char_indices()
            .find(|(i, c)| {
                matches!(c, '.' | '?' | '!' | ';') && rest[i + 1..].starts_with(char::is_whitespace)
            })
            .map_or(rest.len(), |(i, _)| i + 1);
        let (part, tail) = rest.split_at(end);
        rest = tail.trim_start();
        Some(part)
    })
}

fn padded(s: &str) -> String {
    format!(
        " {} ",
        fold(s)
            .replace('’', "'")
            .replace(['.', ',', '!', '?', ';', '(', ')', '"'], " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    )
}

/// Fixed work per byte: each line is scanned a constant number of times,
/// and phrase searches use only fixed literals. Bound retained evidence
/// independently of input size. Latest human turn controls reply state.
/// Later transactional alerts can raise urgency without requesting a reply.
pub fn analyze_thread(messages: &[Message<'_>]) -> ThreadIntel {
    let mut out = ThreadIntel::default();
    for (index, m) in messages.iter().enumerate() {
        let from = fold(m.from);
        let lines = || std::iter::once(m.subject.trim()).chain(visible(m.body));
        let contains = |s: &str, needles: &[&str]| needles.iter().any(|n| s.contains(n));
        let bulk = contains(&from, &["newsletter", "bulten@"])
            || lines().any(|l| {
                contains(
                    &fold(l),
                    &[
                        "unsubscribe",
                        "manage preferences",
                        "view in browser",
                        "newsletter",
                        "abonelikten cik",
                        "aboneligi kaldir",
                        "tarayicida goruntule",
                        "haftalik bulten",
                    ],
                )
            });
        let automatic =
            bulk || contains(
                &from,
                &[
                    "noreply",
                    "no-reply",
                    "no_reply",
                    "do-not-reply",
                    "donotreply",
                    "alerts@",
                    "notifications@",
                    "bildirim@",
                    "yanitlamayin",
                ],
            ) || lines().any(|l| {
                contains(
                    &fold(l),
                    &[
                        "automated message",
                        "automated alert",
                        "automated notification",
                        "automatically generated",
                        "system alert",
                        "otomatik bildirim",
                        "automatic reply",
                        "do not reply",
                        "otomatik mesaj",
                        "otomatik yanit",
                        "yanitlamayin",
                    ],
                )
            });
        let mut request = false;
        let mut question = false;
        let mut no_reply = false;
        let mut urgent = false;
        let mut soon = false;
        let mut deadline = false;
        let mut billing_score = 0;
        let start = out.billing.len();
        let mut pending = Vec::new();
        let mut last_kind = None;

        for text in lines().flat_map(sentences) {
            let p = padded(text);
            let has = |patterns: &[&str]| contains(&p, patterns);
            let near = has(&[
                " today ",
                " tomorrow ",
                " tonight ",
                " eod ",
                " bugun ",
                " yarin ",
                " 1 day ",
                " 24 hours ",
                " 1 gun ",
                " 24 saat ",
            ]);
            let hint = date_hint(text);
            if !automatic {
                urgent |= has(&[
                    " urgent ",
                    " urgent:",
                    " asap ",
                    " immediately ",
                    " acil ",
                    " acil:",
                    " hemen ",
                ]) && !has(&[" not urgent ", " no rush ", " acil degil "]);
                no_reply |= has(&[
                    " no reply needed ",
                    " no response needed ",
                    " no need to reply ",
                    " yanit gerekmez ",
                    " cevap vermenize gerek yok ",
                ]);
                question |=
                    text.ends_with('?') && !has(&[" no reply needed ", " fyi ", " gerek yok "]);
                if let Some((kind, base)) = classify(&p) {
                    if kind != ActionKind::Commitment {
                        request = true;
                        soon |= near;
                        deadline |= hint.is_some();
                    }
                    if out.actions.len() < 128 {
                        let end = text.floor_char_boundary(1024);
                        out.truncated |= end < text.len();
                        out.actions.push(Action {
                            message_index: index,
                            kind,
                            text: text[..end].into(),
                            confidence: base + if hint.is_some() { 2 } else { 0 },
                            due_hint: hint.clone(),
                        });
                    } else {
                        out.truncated = true
                    }
                }
            }
            let invoice = has(&[
                " invoice ",
                " invoice:",
                " fatura ",
                " fatura:",
                " faturasi ",
                " faturaniz ",
                " faturaniz:",
                " payment due ",
                " payment due:",
                " past due ",
                " son odeme ",
                " amount due ",
                " overdue ",
                " vadesi ",
            ]);
            let renewal = has(&[
                " renewal ",
                " renewal:",
                " renews ",
                " auto-renew ",
                " will renew ",
                " yenileme ",
                " yenilenecek ",
                " yenilenir ",
                " yenileniyor ",
                " yenilenme ",
            ]) && !has(&[
                " will not renew ",
                " renewal cancelled ",
                " renewal canceled ",
                " yenilenmeyecek ",
            ]);
            let trial = has(&[" trial ", " deneme ", " trial:"])
                && has(&[
                    " ends ",
                    " ending ",
                    " expires ",
                    " will expire ",
                    " will end ",
                    " ends:",
                    " expiring ",
                    " sona er",
                    " bitiyor ",
                    " bitecek ",
                    " bitis ",
                ]);
            if bulk && !(invoice && has(&[" amount due ", " son odeme ", " payment due "])) {
                continue;
            }
            let due_line = has(&[" due ", " due:", " son odeme ", " vade ", " vadesi "]);
            let signals = [
                (BillingKind::Invoice, invoice),
                (BillingKind::Renewal, renewal),
                (BillingKind::TrialEnding, trial),
            ];
            let explicit = invoice || renewal || trial;
            let money = amounts(&fold(text));
            if !explicit && last_kind.is_none() {
                for a in money {
                    if pending.len() < 16 && !pending.contains(&a) {
                        pending.push(a)
                    }
                }
                continue;
            }
            for (kind, matched) in signals {
                if !matched && (explicit || last_kind != Some(kind)) {
                    continue;
                }
                last_kind = Some(kind);
                if !out.billing[start..].iter().any(|b| b.kind == kind) {
                    if out.billing.len() >= 128 {
                        out.truncated = true;
                        continue;
                    }
                    out.billing.push(Billing {
                        message_index: index,
                        kind,
                        vendor: vendor(&from),
                        amounts: vec![],
                        date_hint: None,
                    });
                }
                if let Some(b) = out.billing[start..].iter_mut().find(|b| b.kind == kind) {
                    for &a in pending.iter().chain(&money) {
                        if !b.amounts.contains(&a) {
                            if b.amounts.len() < 16 {
                                b.amounts.push(a)
                            } else {
                                out.truncated = true
                            }
                        }
                    }
                    if hint.is_some()
                        && (b.date_hint.is_none()
                            || due_line
                            || (matched && kind != BillingKind::Invoice))
                    {
                        b.date_hint = hint.clone()
                    }
                }
            }
            pending.clear();
            if explicit || due_line || hint.is_some() {
                let score = if has(&[" overdue ", " past due ", " gecikmis "]) {
                    85
                } else if near {
                    70
                } else if trial || due_line {
                    50
                } else {
                    20
                };
                billing_score = billing_score.max(score);
            }
        }
        if m.outgoing {
            out.reply_needed = false;
            out.urgency = 0;
        } else if !automatic {
            out.reply_needed = !no_reply && (request || question);
            out.urgency = (if request {
                45
            } else if question {
                30
            } else {
                0
            }) + if urgent { 30 } else { 0 }
                + if soon {
                    25
                } else if deadline {
                    10
                } else {
                    0
                };
        }
        if !m.outgoing {
            out.urgency = out.urgency.max(billing_score)
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use ActionKind::*;
    use BillingKind::*;
    fn message(body: &str) -> Message<'_> {
        Message {
            from: "Ada <ada@example.org>",
            subject: "",
            body,
            outgoing: false,
        }
    }
    fn read(body: &str) -> ThreadIntel {
        analyze_thread(&[message(body)])
    }
    fn check(body: &str, kind: ActionKind, date: Option<&str>) {
        let r = read(body);
        assert_eq!(r.actions.len(), 1, "{body}");
        let a = &r.actions[0];
        assert_eq!(a.kind, kind);
        assert_eq!(a.due_hint.as_deref(), date);
        assert_eq!(a.text, body);
        assert!((80..=100).contains(&a.confidence));
        assert_eq!(r.reply_needed, kind != Commitment);
    }
    #[test]
    fn review() {
        check("Please review by Friday.", Request, Some("Friday"))
    }
    #[test]
    fn send() {
        check("Can you send the PDF?", Request, None)
    }
    #[test]
    fn dated_task() {
        check(
            "Action item: book flights by March 12, 2027.",
            Task,
            Some("March 12 2027"),
        )
    }
    #[test]
    fn turkish_send() {
        check("Lütfen Cuma’ya kadar gönder.", Request, Some("Cuma"))
    }
    #[test]
    fn turkish_approval() {
        check("Bunu onaylar mısın?", Request, None)
    }
    #[test]
    fn turkish_task() {
        check(
            "Yapılacak: 5 Şubat 2027 tarihine kadar test et.",
            Task,
            Some("5 Şubat 2027"),
        )
    }
    #[test]
    fn tr_caps() {
        check("LÜTFEN YARIN GÖNDERİN.", Request, Some("YARIN"))
    }
    #[test]
    fn polite_plural() {
        check("Belgeleri gönderir misiniz?", Request, None)
    }
    #[test]
    fn promise() {
        check("I will review tomorrow.", Commitment, Some("tomorrow"))
    }
    #[test]
    fn apostrophe() {
        check(
            "I’ll send it by next Monday.",
            Commitment,
            Some("next Monday"),
        )
    }
    #[test]
    fn turkish_promise() {
        check("Yarın göndereceğim.", Commitment, Some("Yarın"))
    }
    #[test]
    fn plural_promise() {
        check("Raporu paylaşacağız.", Commitment, None)
    }
    #[test]
    fn separate_sentences() {
        let r = read("I'll send it. Please review by Friday.");
        assert_eq!(r.actions.len(), 2);
        assert!(r.reply_needed)
    }
    #[test]
    fn confidence_bonus() {
        assert!(
            read("Please review tomorrow").actions[0].confidence
                > read("Please review").actions[0].confidence
        )
    }
    #[test]
    fn empty() {
        assert_eq!(analyze_thread(&[]), ThreadIntel::default())
    }
    #[test]
    fn subject_request() {
        assert!(
            analyze_thread(&[Message {
                subject: "Please review",
                ..message("")
            }])
            .reply_needed
        )
    }
    #[test]
    fn question() {
        let r = read("Is Tuesday good?");
        assert!(r.reply_needed);
        assert!(r.actions.is_empty())
    }
    #[test]
    fn high_priority() {
        assert_eq!(read("Urgent: please sign today!").urgency, 100)
    }
    #[test]
    fn tr_priority() {
        assert_eq!(read("ACİL: Lütfen yarın gönder.").urgency, 100)
    }
    #[test]
    fn no_rush() {
        assert_eq!(read("Not urgent, please review.").urgency, 45)
    }
    #[test]
    fn negated() {
        assert!(read("I will not send it. Please ignore this.")
            .actions
            .is_empty())
    }
    #[test]
    fn boundaries() {
        assert_eq!(read("Displeased with insurgent rhetoric.").urgency, 0)
    }
    #[test]
    fn outgoing_clears() {
        let r = analyze_thread(&[
            message("Can you send it?"),
            Message {
                outgoing: true,
                ..message("I'll send it today.")
            },
        ]);
        assert_eq!(r.actions[1].message_index, 1);
        assert!(!r.reply_needed);
        assert_eq!(r.urgency, 0)
    }
    #[test]
    fn quoted() {
        assert_eq!(
            read("Thanks!\n> Can you review?\nOn Monday Ada wrote:\nUrgent: please pay."),
            ThreadIntel::default()
        )
    }
    #[test]
    fn turkish_quote() {
        assert_eq!(
            read("Tamam.\nAli yazdı:\nLütfen gönder."),
            ThreadIntel::default()
        )
    }
    #[test]
    fn newsletter() {
        assert_eq!(
            read("URGENT! Can you help? Your trial ends tomorrow.\nUnsubscribe"),
            ThreadIntel::default()
        )
    }
    #[test]
    fn turkish_newsletter() {
        assert_eq!(
            read("Lütfen hemen satın alın!\nAbonelikten çık"),
            ThreadIntel::default()
        )
    }
    #[test]
    fn alert() {
        assert_eq!(
            read("Automated alert: please review immediately!"),
            ThreadIntel::default()
        )
    }
    #[test]
    fn automated_preserves_human() {
        let r = analyze_thread(&[
            message("Please call"),
            Message {
                from: "no-reply@example.org",
                ..message("Can you rate us?")
            },
        ]);
        assert_eq!(r.actions.len(), 1);
        assert!(r.reply_needed)
    }
    #[test]
    fn transactional() {
        let r = analyze_thread(&[Message {
            from: "NoReply@billing.NETFLIX.com",
            subject: "Invoice",
            ..message("Please pay $12.50.\nDue: 2027-01-09")
        }]);
        assert!(!r.reply_needed);
        let b = &r.billing[0];
        assert_eq!(b.kind, Invoice);
        assert_eq!(b.vendor.as_deref(), Some("Netflix"));
        assert_eq!(b.amounts[0].minor_units, 1250);
        assert_eq!(b.date_hint.as_deref(), Some("2027-01-09"))
    }
    #[test]
    fn lira() {
        let r = read("Faturanız 1.234,56 TL. Son ödeme tarihi: 12.03.2027.");
        let b = &r.billing[0];
        assert_eq!(b.date_hint.as_deref(), Some("12.03.2027"));
        assert_eq!(
            b.amounts,
            [Amount {
                currency: "TRY",
                minor_units: 123456
            }]
        )
    }
    #[test]
    fn renewal() {
        let r = read("Subscription renews on May 5 for £29.99.");
        let b = &r.billing[0];
        assert_eq!(b.kind, Renewal);
        assert_eq!(b.date_hint.as_deref(), Some("May 5"));
        assert_eq!(b.amounts[0].currency, "GBP")
    }
    #[test]
    fn turkish_renewal() {
        let r = read("Aboneliğiniz 15 Mart tarihinde yenilenecek. €19,90");
        assert_eq!(r.billing[0].kind, Renewal);
        assert_eq!(r.billing[0].amounts[0].minor_units, 1990)
    }
    #[test]
    fn trial() {
        let r = read("Your free trial ends in 3 days.");
        assert_eq!(r.billing[0].kind, TrialEnding);
        assert_eq!(r.billing[0].date_hint.as_deref(), Some("in 3 days"))
    }
    #[test]
    fn turkish_trial() {
        let r = read("Deneme süreniz yarın sona eriyor.");
        assert_eq!(r.billing[0].kind, TrialEnding);
        assert_eq!(r.urgency, 70)
    }
    #[test]
    fn no_trial_offer() {
        assert!(read("Start your free trial today!").billing.is_empty())
    }
    #[test]
    fn cancelled() {
        assert!(read("Subscription will not renew.").billing.is_empty())
    }
    #[test]
    fn overdue() {
        assert_eq!(read("Invoice overdue").urgency, 85)
    }
    #[test]
    fn domain_boundary() {
        assert_eq!(vendor("a@notapple.com").as_deref(), Some("notapple.com"))
    }
    #[test]
    fn aws_alias() {
        assert_eq!(vendor("a@billing.aws.amazon.com").as_deref(), Some("AWS"))
    }
    #[test]
    fn currency_formats() {
        for (s, code, value) in [
            ("₺15", "TRY", 1500),
            ("try 3,5", "TRY", 350),
            ("usd1,200.50", "USD", 120050),
            ("99eur", "EUR", 9900),
            ("gbp 8", "GBP", 800),
        ] {
            assert_eq!(
                amounts(s),
                [Amount {
                    currency: code,
                    minor_units: value
                }]
            )
        }
    }
    #[test]
    fn overflow() {
        assert!(amounts("$9999999999999999999999").is_empty())
    }
    #[test]
    fn malformed() {
        assert!(amounts("usd 12,34,56").is_empty())
    }
    #[test]
    fn no_billing_context() {
        assert!(read("Lunch cost $25").billing.is_empty())
    }
    #[test]
    fn repeatable() {
        let s = "Please review. Invoice €19.90 due tomorrow.";
        assert_eq!(read(s), read(s))
    }
    #[test]
    fn hostile_no_match() {
        let s = "a".repeat(250_000) + "!";
        assert_eq!(read(&s), ThreadIntel::default())
    }
    #[test]
    fn punctuation_run() {
        let s = "(".repeat(100_000) + &")".repeat(100_000);
        assert_eq!(read(&s), ThreadIntel::default())
    }
    #[test]
    fn bounded_results() {
        let r = read(&"Please review! ".repeat(500));
        assert!(r.truncated);
        assert_eq!(r.actions.len(), 128)
    }
    #[test]
    fn unicode_boundary() {
        let r = read(&format!("Please review {}", "🕊".repeat(500)));
        assert!(r.truncated);
        assert!(r.actions[0].text.len() <= 1024)
    }

    #[test]
    fn independent_bills() {
        let r = read("Invoice 123 USD 9.99 due Friday. Plan renews Monday for €15.");
        assert_eq!(r.billing.len(), 2);
        assert_eq!(
            r.billing[0].amounts,
            [Amount {
                currency: "USD",
                minor_units: 999
            }]
        );
        assert_eq!(
            r.billing[1].amounts,
            [Amount {
                currency: "EUR",
                minor_units: 1500
            }]
        );
        assert_eq!(r.billing[0].date_hint.as_deref(), Some("Friday"));
        assert_eq!(r.billing[1].date_hint.as_deref(), Some("Monday"));
    }
    #[test]
    fn date_precedence() {
        let r = read("Invoice issued January 1. Due January 30.");
        assert_eq!(r.billing[0].date_hint.as_deref(), Some("January 30"))
    }
    #[test]
    fn automatic_turkish() {
        assert_eq!(
            read("Otomatik bildirim: Lütfen hemen inceleyin."),
            ThreadIntel::default()
        )
    }
    #[test]
    fn trial_expiry() {
        assert_eq!(
            read("Your trial will expire tomorrow.").billing[0].kind,
            TrialEnding
        )
    }
    #[test]
    fn long_currency() {
        assert!(amounts(&format!("£{}", "9,".repeat(100000))).is_empty())
    }

    #[test]
    fn grouped_price_is_not_date() {
        let r = read("Fatura: 1.250.000 TL");
        assert_eq!(r.billing[0].date_hint, None);
        assert_eq!(r.billing[0].amounts[0].minor_units, 125000000)
    }
    #[test]
    fn calendar_hints() {
        for d in ["01/31/2027", "31/01/27", "2027-01-31", "1/5"] {
            assert!(numeric_date(d))
        }
        for d in ["13/13", "2027-00-10", "1.2.3", "100/200", "1.2-27"] {
            assert!(!numeric_date(d))
        }
    }
    #[test]
    fn explicit_no_reply() {
        let r = read("Please read this by Friday. No reply needed.");
        assert!(!r.reply_needed);
        assert_eq!(r.actions.len(), 1)
    }
}
