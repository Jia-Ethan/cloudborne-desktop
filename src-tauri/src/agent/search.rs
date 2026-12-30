use crate::error::{Error, Result};
use base64::Engine;
use regex::Regex;
use reqwest::Url;
use serde::Serialize;
use std::{sync::LazyLock, time::Duration};

const HOSTS: [&str; 3] = ["html.duckduckgo.com", "cn.bing.com", "www.bing.com"];

#[derive(Debug, Serialize)]
pub(super) struct Hit {
    title: String,
    url: String,
    snippet: String,
}

fn decode(s: &str) -> String {
    static ENTITY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"&#(x[0-9a-fA-F]+|\d+);").unwrap());
    ENTITY
        .replace_all(s, |caps: &regex::Captures<'_>| {
            let raw = &caps[1];
            let n = if let Some(hex) = raw.strip_prefix('x') {
                u32::from_str_radix(hex, 16)
            } else {
                raw.parse()
            };
            n.ok().and_then(char::from_u32).unwrap_or(' ').to_string()
        })
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

fn clean(s: &str, n: usize) -> String {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());
    let text = decode(&TAG.replace_all(s, ""));
    super::protocol::scrub(&text.split_whitespace().collect::<Vec<_>>().join(" "))
        .chars()
        .take(n)
        .collect()
}

fn link(raw: &str) -> Option<String> {
    let raw = decode(raw);
    let mut url = Url::parse("https://html.duckduckgo.com/")
        .unwrap()
        .join(&raw)
        .ok()?;
    if matches!(
        url.host_str(),
        Some("duckduckgo.com" | "html.duckduckgo.com")
    ) {
        let (_, target) = url.query_pairs().find(|(k, _)| k == "uddg")?;
        url = Url::parse(&target).ok()?;
    } else if matches!(url.host_str(), Some("www.bing.com" | "cn.bing.com"))
        && url.path() == "/ck/a"
    {
        let (_, target) = url.query_pairs().find(|(k, _)| k == "u")?;
        let data = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(target.strip_prefix("a1")?.trim_end_matches('='))
            .ok()?;
        url = Url::parse(std::str::from_utf8(&data).ok()?).ok()?;
    }
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 2048
    {
        return None;
    }
    Some(url.into())
}

fn parse(html: &str, limit: usize) -> Vec<Hit> {
    static TITLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)(?:<h2\b[^>]*>\s*<a\b|<a\b[^>]*\bclass\s*=\s*["'][^"']*result__a\b[^"']*["'])[^>]*>(.*?)</a>"#).unwrap()
    });
    static HREF: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?is)\bhref\s*=\s*["']([^"']+)["']"#).unwrap());
    static SNIPPET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)<(?:p\b[^>]*|(?:a|div)\b[^>]*result__snippet[^>]*)>(.*?)</(?:a|p|div)>"#)
            .unwrap()
    });
    let mut results = vec![];
    let mut titles = TITLE.captures_iter(html).peekable();
    while let Some(c) = titles.next() {
        let full = c.get(0).unwrap();
        let Some(link) = HREF.captures(full.as_str()).and_then(|v| link(&v[1])) else {
            continue;
        };
        let title = clean(&c[1], 240);
        if title.is_empty() || results.iter().any(|h: &Hit| h.url == link) {
            continue;
        }
        let end = titles
            .peek()
            .map_or(html.len(), |v| v.get(0).unwrap().start());
        let snippet = SNIPPET
            .captures(&html[full.end()..end])
            .map(|s| clean(&s[1], 512))
            .unwrap_or_default();
        results.push(Hit {
            title,
            url: link,
            snippet,
        });
        if results.len() >= limit.clamp(1, 8) {
            break;
        }
    }
    results
}

// Prepared.http is StationClient::no_redirect_http (Policy::none). Never send
// relay authorization headers, cookies, or page-provided URLs to the engine.
async fn fetch(http: &reqwest::Client, host: &str, query: &str) -> Option<String> {
    if !HOSTS.contains(&host) {
        return None;
    }
    let path = if host == HOSTS[0] { "html/" } else { "search" };
    let url = Url::parse(&format!("https://{host}/{path}")).ok()?;
    let mut response = http
        .get(url)
        .query(&[("q", query)])
        .timeout(Duration::from_secs(10))
        .header("Accept", "text/html")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() || response.url().host_str() != Some(host) {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

pub(super) async fn search(http: &reqwest::Client, query: &str, limit: usize) -> Result<Vec<Hit>> {
    let mut success = false;
    for host in HOSTS {
        if let Some(html) = fetch(http, host, query).await {
            success = true;
            let results = parse(&html, limit);
            if !results.is_empty() {
                return Ok(results);
            }
        }
    }
    if success {
        Ok(vec![])
    } else {
        Err(Error::Other("Search endpoints unavailable".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_extracts_duck_and_bing_without_unsafe_links() {
        let html = r#"<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpage&amp;rut=0"><b>One</b> &amp; two</a>
        <a class="result__snippet">text &#x732B; <b>sk-sample</b></a>
        <a class="result__a" href="javascript:alert(1)">bad</a>
        <li class="b_algo"><h2><a href="https://example.net/">Three</a></h2><div class="b_caption"><p>Summary</p></div></li>"#;
        let hits = parse(html, 8);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "One & two");
        assert_eq!(hits[0].url, "https://example.org/page");
        assert_eq!(hits[0].snippet, "text 猫 [redacted]");
        assert_eq!(hits[1].snippet, "Summary");
        assert_eq!(parse(html, 1).len(), 1);
    }
}
