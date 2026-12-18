//! The only HTTP client used for URLs that come from mail or from a sender's
//! domain: public destinations only, checked redirects, bounded bodies.

use std::{sync::Arc, time::Duration};

use once_cell::sync::Lazy;

fn is_public_image_ip(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;

    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !matches!(
                (a, b, c),
                (0 | 10 | 127 | 224..=255, _, _)
                    | (100, 64..=127, _)
                    | (169, 254, _)
                    | (172, 16..=31, _)
                    | (192, 0, 0 | 2)
                    | (192, 88, 99)
                    | (192, 168, _)
                    | (198, 18 | 19, _)
                    | (198, 51, 100)
                    | (203, 0, 113)
            )
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            // Global unicast only, excluding transition and documentation ranges.
            segments[0] & 0xe000 == 0x2000
                && !(segments[0] == 0x2001 && (segments[1] < 0x0200 || segments[1] == 0x0db8))
                && segments[0] != 0x2002
                && segments[0] != 0x3fff
        }
    }
}

pub fn is_public_image_url(url: &reqwest::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    match url.host() {
        Some(url::Host::Ipv4(ip)) => is_public_image_ip(ip.into()),
        Some(url::Host::Ipv6(ip)) => is_public_image_ip(ip.into()),
        Some(url::Host::Domain(_)) => true,
        None => false,
    }
}

/// Hosts that serve email open-tracking pixels. A subdomain matches too, so
/// only list names that do not also host ordinary message images.
const TRACKING_PIXEL_HOSTS: &[&str] = &[
    "bl-1.com",
    "ct.sendgrid.net",
    "getnotify.com",
    "google-analytics.com",
    "list-manage.com",
    "mailfoogae.appspot.com",
    "mailstat.us",
    "mailtrack.io",
    "mandrillapp.com",
    "mltrk.io",
    "pstmrk.it",
    "r.superhuman.com",
    "t.sidekickopen01.com",
    "t.yesware.com",
    "track.customer.io",
    "track.hubspot.com",
    "tracking.cirrusinsight.com",
];

pub fn is_tracking_pixel_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    TRACKING_PIXEL_HOSTS.iter().any(|tracker| {
        host.strip_suffix(tracker)
            .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
    })
}

struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let host = name.as_str();
            let addresses: Vec<_> = tokio::net::lookup_host((host, 0))
                .await?
                .filter(|address| is_public_image_ip(address.ip()))
                .collect();
            if addresses.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Host has no public address",
                )
                .into());
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn public_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .referer(false)
        .dns_resolver(Arc::new(PublicDns))
        .timeout(Duration::from_secs(12))
        .user_agent("guvercin/1.0")
}

static CLIENT: Lazy<Result<reqwest::Client, String>> = Lazy::new(|| {
    public_client()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let previous = attempt.previous();
            let allowed = redirect_allowed(previous.len(), attempt.url())
                && previous
                    .last()
                    .is_none_or(|from| !is_scheme_downgrade(from, attempt.url()));
            if allowed {
                attempt.follow()
            } else {
                attempt.error("Invalid image redirect")
            }
        }))
        .build()
        .map_err(|e| e.to_string())
});

static UNSUBSCRIBE_CLIENT: Lazy<Result<reqwest::Client, String>> = Lazy::new(|| {
    public_client()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())
});

pub(crate) async fn post_list_unsubscribe(url: reqwest::Url) -> Result<(), FetchError> {
    if url.scheme() != "https" || !is_public_image_url(&url) {
        return Err(FetchError::Blocked);
    }
    let response = UNSUBSCRIBE_CLIENT
        .as_ref()
        .map_err(|e| FetchError::Request(e.clone()))?
        .post(url)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(crate::list_unsubscribe::ONE_CLICK_FORM)
        .send()
        .await
        .map_err(|e| FetchError::Request(e.without_url().to_string()))?;
    if !response.status().is_success() {
        return Err(FetchError::Status(response.status()));
    }
    Ok(())
}

/// A redirect may never take a request from HTTPS back to plain HTTP: that
/// would expose the rest of the chain to anyone on the network path.
fn is_scheme_downgrade(from: &reqwest::Url, to: &reqwest::Url) -> bool {
    from.scheme() == "https" && to.scheme() != "https"
}

fn redirect_allowed(previous: usize, url: &reqwest::Url) -> bool {
    previous <= 5 && is_public_image_url(url) && !is_tracking_pixel_url(url)
}

/// Shared so connections are pooled.
pub fn client() -> Result<&'static reqwest::Client, String> {
    CLIENT.as_ref().map_err(Clone::clone)
}

#[derive(Debug)]
pub enum FetchError {
    Blocked,
    TooLarge,
    Status(reqwest::StatusCode),
    Request(String),
}

/// Sends a GET to a public destination. IP literals never reach the DNS
/// resolver, so the URL itself is checked here too.
pub async fn get(url: reqwest::Url) -> Result<reqwest::Response, FetchError> {
    if !is_public_image_url(&url) || is_tracking_pixel_url(&url) {
        return Err(FetchError::Blocked);
    }
    let response = client()
        .map_err(FetchError::Request)?
        .get(url)
        .send()
        .await
        .map_err(|e| FetchError::Request(e.without_url().to_string()))?;
    if !response.status().is_success() {
        return Err(FetchError::Status(response.status()));
    }
    Ok(response)
}

pub async fn read_limited(
    mut response: reqwest::Response,
    max: usize,
) -> Result<Vec<u8>, FetchError> {
    if response
        .content_length()
        .is_some_and(|size| size > max as u64)
    {
        return Err(FetchError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| FetchError::Request(e.without_url().to_string()))?
    {
        if chunk.len() > max - bytes.len() {
            return Err(FetchError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_image_destinations_are_allowed() {
        for address in [
            "127.0.0.1",
            "169.254.3.1",
            "100.64.0.1",
            "10.0.0.1",
            "192.168.1.1",
            "172.16.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fe80::1",
        ] {
            assert!(!is_public_image_ip(address.parse().unwrap()), "{address}");
        }
        for address in ["8.8.8.8", "2606:4700:4700::1111"] {
            assert!(is_public_image_ip(address.parse().unwrap()), "{address}");
        }
        assert!(!is_public_image_url(
            &reqwest::Url::parse("http://127.0.0.1:5500/health").unwrap()
        ));
        assert!(!is_public_image_url(
            &reqwest::Url::parse("https://user:pass@example.test/image").unwrap()
        ));
    }

    async fn serve(
        response: &'static [u8],
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = socket.read(&mut [0; 1024]).await;
                let _ = socket.write_all(response).await;
            }
        });
        (address.to_string(), hits)
    }

    #[tokio::test]
    async fn loopback_is_never_contacted() {
        let (address, hits) = serve(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").await;
        let port = address.rsplit(':').next().unwrap();
        for url in [
            format!("http://{address}/"),
            format!("http://localhost:{port}/"),
            format!("http://[::1]:{port}/"),
        ] {
            assert!(
                get(reqwest::Url::parse(&url).unwrap()).await.is_err(),
                "{url}"
            );
        }
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn tracking_pixel_hosts_are_recognised() {
        let tracked = |url: &str| is_tracking_pixel_url(&reqwest::Url::parse(url).unwrap());
        for url in [
            "https://mailtrack.io/trace/mail/abc.png",
            "https://u1.ct.sendgrid.net/wf/open?upn=1",
            "https://US2.List-Manage.com./track/open.php",
        ] {
            assert!(tracked(url), "{url}");
            assert!(!redirect_allowed(1, &reqwest::Url::parse(url).unwrap()));
        }
        for url in [
            "https://example.test/mailtrack.io.png",
            "https://notmailtrack.io/a.png",
            "https://mailtrack.io.example.test/a.png",
            "https://mcusercontent.com/logo.png",
        ] {
            assert!(!tracked(url), "{url}");
        }
    }

    #[tokio::test]
    async fn tracking_hosts_are_blocked_before_the_first_request() {
        let url = reqwest::Url::parse("https://mailtrack.io/trace").unwrap();
        assert!(matches!(get(url).await, Err(FetchError::Blocked)));
    }

    #[tokio::test]
    async fn redirect_does_not_forward_the_original_url() {
        use axum::{http::HeaderMap, response::Redirect, routing::get, Router};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/original", get(|| async { Redirect::temporary("/next") }))
            .route(
                "/next",
                get(|headers: HeaderMap| async move {
                    assert!(!headers.contains_key(reqwest::header::REFERER));
                    reqwest::StatusCode::NO_CONTENT
                }),
            );
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        // Permit local redirects in this fixture while keeping the production client options.
        let response = public_client()
            .build()
            .unwrap()
            .get(format!("http://{address}/original?account=fixture"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);
        task.abort();
    }

    #[tokio::test]
    async fn request_errors_exclude_the_original_url() {
        let url = reqwest::Url::parse("http://localhost/?private=fixture").unwrap();
        let Err(FetchError::Request(message)) = get(url).await else {
            panic!("expected a rejected DNS lookup");
        };
        assert!(!message.contains("private=fixture"));
    }

    #[test]
    fn redirects_to_private_destinations_are_refused() {
        let private = reqwest::Url::parse("http://169.254.169.254/latest").unwrap();
        let public = reqwest::Url::parse("https://example.test/a.png").unwrap();
        assert!(!redirect_allowed(1, &private));
        assert!(!redirect_allowed(6, &public));
        assert!(redirect_allowed(1, &public));
    }

    #[test]
    fn https_to_http_redirect_downgrade_is_refused() {
        let secure = reqwest::Url::parse("https://example.test/a.png").unwrap();
        let plain = reqwest::Url::parse("http://example.test/a.png").unwrap();
        assert!(is_scheme_downgrade(&secure, &plain));
        assert!(!is_scheme_downgrade(&secure, &secure));
        assert!(!is_scheme_downgrade(&plain, &secure));
        assert!(!is_scheme_downgrade(&plain, &plain));
    }

    #[tokio::test]
    async fn oversized_bodies_are_rejected_with_and_without_a_declared_length() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for response in [
            &b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\n123456789"[..],
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n123456789",
        ] {
            let (address, _) = serve(response).await;
            let url = format!("http://{address}/");
            let big = client.get(&url).send().await.unwrap();
            assert!(matches!(
                read_limited(big, 8).await,
                Err(FetchError::TooLarge)
            ));
            let fits = client.get(&url).send().await.unwrap();
            assert_eq!(read_limited(fits, 9).await.unwrap(), b"123456789");
        }
    }
}
