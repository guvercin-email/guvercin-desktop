use mailparse::MailHeaderMap;
use reqwest::Url;
use serde::Serialize;

pub(crate) const ONE_CLICK_FORM: &str = "List-Unsubscribe=One-Click";

#[derive(Serialize)]
pub struct ListUnsubscribe {
    pub url: String,
    pub one_click: bool,
}

/// Every safe `<…>` target in a `List-Unsubscribe` value, in header order.
pub(crate) fn candidates(header: &str) -> impl Iterator<Item = Url> + '_ {
    header
        .split_inclusive('>')
        .filter_map(|part| part.strip_suffix('>'))
        .filter_map(|part| part.split_once('<'))
        .filter_map(|(_, candidate)| parse_url(candidate))
}

pub(crate) fn parse(headers: &[mailparse::MailHeader<'_>]) -> Option<ListUnsubscribe> {
    let header = headers.get_first_value("List-Unsubscribe")?;
    let mut urls = candidates(&header);
    let first = urls.next()?;

    let post = headers.get_all_values("List-Unsubscribe-Post");
    if matches!(post.as_slice(), [value] if value.trim() == ONE_CLICK_FORM)
        && headers.get_all_headers("List-Unsubscribe").len() == 1
    {
        let mut https = std::iter::once(first.clone())
            .chain(urls)
            .filter(|url| url.scheme() == "https");
        if let (Some(url), None) = (https.next(), https.next()) {
            return Some(ListUnsubscribe {
                url: url.into(),
                one_click: true,
            });
        }
    }
    Some(ListUnsubscribe {
        url: first.into(),
        one_click: false,
    })
}

pub(crate) fn parse_url(value: &str) -> Option<Url> {
    let value = value.trim();
    if value.len() > 8192
        || value
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '<' | '>' | '\\'))
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    let allowed = match url.scheme() {
        "https" => {
            value
                .get(..8)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
                && value
                    .get(8..)
                    .is_some_and(|authority| !authority.starts_with('/'))
                && is_unsubscribe_https(&url)
        }
        "mailto" => is_unsubscribe_mailto(&url),
        _ => false,
    };
    allowed.then_some(url)
}

pub(crate) fn is_unsubscribe_https(url: &Url) -> bool {
    if url.scheme() != "https" || !crate::safe_fetch::is_public_image_url(url) {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(domain)) => {
            let domain = domain.trim_end_matches('.');
            domain.contains('.')
                && ![".localhost", ".local", ".home.arpa"]
                    .iter()
                    .any(|suffix| domain.ends_with(suffix))
                && domain != "home.arpa"
        }
        Some(_) => true,
        None => false,
    }
}

fn is_unsubscribe_mailto(url: &Url) -> bool {
    use percent_encoding::percent_decode_str;

    let Ok(address) = percent_decode_str(url.path()).decode_utf8() else {
        return false;
    };
    let Some((local, domain)) = address.split_once('@') else {
        return false;
    };
    url.cannot_be_a_base()
        && url.fragment().is_none()
        && !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && !address.chars().any(|c| {
            c.is_control() || c.is_whitespace() || matches!(c, ',' | ';' | '<' | '>' | '?' | '#')
        })
        && url.query_pairs().all(|(name, value)| {
            if name.eq_ignore_ascii_case("subject") {
                !value.chars().any(char::is_control)
            } else if name.eq_ignore_ascii_case("body") {
                !value
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
            } else {
                false
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn from_raw(raw: &str) -> Option<ListUnsubscribe> {
        let (headers, _) = mailparse::parse_headers(raw.as_bytes()).unwrap();
        parse(&headers)
    }

    #[test]
    fn folded_headers_prefer_https_for_one_click() {
        let result = from_raw(concat!(
            "List-Unsubscribe: <mailto:list@example.com?subject=unsubscribe>,\r\n",
            " <https://example.com/leave?token=a,b>\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\n",
        ))
        .unwrap();
        assert_eq!(result.url.as_str(), "https://example.com/leave?token=a,b");
        assert!(result.one_click);
    }

    #[test]
    fn manual_unsubscribe_uses_first_safe_url_and_requires_exact_post_value() {
        let result = from_raw(concat!(
            "List-Unsubscribe: <javascript:alert(1)>, <data:text/plain,no>, ",
            "<mailto:list@example.com>, <https://example.com/leave>\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click&extra=1\r\n\r\n",
        ))
        .unwrap();
        assert_eq!(result.url.as_str(), "mailto:list@example.com");
        assert!(!result.one_click);
    }

    #[test]
    fn manual_mailto_keeps_the_recipient_and_message_fields() {
        let url =
            "mailto:list%40example.com?subject=Unsubscribe&body=Please%20unsubscribe%0D%0AThanks";
        assert_eq!(parse_url(url).unwrap().as_str(), url);
        assert!(parse_url("mailto:list@example.com?to=other@example.com").is_none());
        assert!(parse_url("mailto:list@example.com?subject=Hello%0AWorld").is_none());
        assert!(parse_url("https://router.home.arpa/leave").is_none());
        assert!(parse_url("https:///example.com/leave").is_none());
    }

    #[test]
    fn rejects_unsafe_urls_and_ambiguous_post_headers() {
        for value in [
            "javascript:alert(1)",
            "data:text/plain,hello",
            "http://example.com",
            "https://localhost./",
            "https://127.0.0.1/",
            "https://user@example.com/",
            "https:example.com",
            "mailto:",
            "mailto://example.com/a@example.com",
            "mailto:a%0d%0a@example.com",
        ] {
            assert!(parse_url(value).is_none(), "{value}");
        }
        let result = from_raw(concat!(
            "List-Unsubscribe: <https://example.com/leave>\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\n",
        ))
        .unwrap();
        assert!(!result.one_click);
    }
}
