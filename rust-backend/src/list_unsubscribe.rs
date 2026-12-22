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
            let host = url.host_str()?.trim_end_matches('.');
            value
                .get(..8)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
                && crate::safe_fetch::is_public_image_url(&url)
                && host != "localhost"
                && !host.ends_with(".localhost")
                && !host.ends_with(".local")
                && (host.contains('.') || matches!(url.host(), Some(url::Host::Ipv6(_))))
        }
        "mailto" => {
            let path = url.path();
            url.cannot_be_a_base()
                && url.fragment().is_none()
                && !path.to_ascii_lowercase().contains("%0a")
                && !path.to_ascii_lowercase().contains("%0d")
                && path.split('@').count() == 2
                && path.split('@').all(|part| !part.is_empty())
        }
        _ => false,
    };
    allowed.then_some(url)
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
