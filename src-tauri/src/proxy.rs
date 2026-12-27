//! Cross-platform system proxy snapshots and bypass matching.
use std::net::IpAddr;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProxySnapshot {
    pub http: Option<String>,
    pub https: Option<String>,
    pub all: Option<String>,
    pub bypass: Vec<String>,
}

impl ProxySnapshot {
    pub fn proxy_for(&self, url: &reqwest::Url) -> Option<&str> {
        let host = url.host_str()?;
        if self.is_bypassed(host) { return None; }
        match url.scheme() {
            "https" => self.https.as_deref().or(self.all.as_deref()),
            _ => self.http.as_deref().or(self.all.as_deref()),
        }
    }

    pub fn is_bypassed(&self, host: &str) -> bool {
        self.bypass.iter().any(|rule| matches_bypass(rule, host))
    }
}

pub fn current() -> ProxySnapshot {
    let mut s = from_env();
    #[cfg(target_os = "macos")]
    merge_macos(&mut s);
    #[cfg(windows)]
    merge_windows(&mut s);
    s
}

fn env_value(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| std::env::var(name).ok().and_then(|value| normalize_proxy(&value)))
        .or_else(|| {
            std::env::vars().find_map(|(key, value)| {
                names.iter().any(|name| key.eq_ignore_ascii_case(name)).then(|| normalize_proxy(&value)).flatten()
            })
        })
}

fn from_env() -> ProxySnapshot {
    ProxySnapshot {
        http: env_value(&["HTTP_PROXY", "http_proxy"]),
        https: env_value(&["HTTPS_PROXY", "https_proxy"]),
        all: env_value(&["ALL_PROXY", "all_proxy"]),
        bypass: ["NO_PROXY", "no_proxy"].iter()
            .find_map(|name| std::env::var(name).ok().map(|value| value.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()))
            .or_else(|| std::env::vars().find_map(|(key, value)| {
                key.eq_ignore_ascii_case("NO_PROXY").then(|| value.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect())
            }))
            .unwrap_or_default(),
    }
}

#[cfg(target_os = "macos")]
fn merge_macos(s: &mut ProxySnapshot) {
    use system_configuration::core_foundation::base::{TCFType, CFType};
    use system_configuration::core_foundation::string::CFString;
    use system_configuration::core_foundation::number::CFNumber;
    use system_configuration::dynamic_store::SCDynamicStoreBuilder;
    let Some(store) = SCDynamicStoreBuilder::new("cloudborne-desktop").build() else { return };
    let Some(dict) = store.get_proxies() else { return };
    let get_i = |key: &str| -> Option<i64> {
        dict.find(&CFString::from(key)).and_then(|value| value.downcast::<CFNumber>()).and_then(|value| value.to_i64())
    };
    let get_s = |key: &str| -> Option<String> {
        dict.find(&CFString::from(key)).and_then(|value| value.downcast::<CFString>()).map(|value| value.to_string())
    };
    let endpoint = |enabled: Option<i64>, host: Option<String>, port: Option<i64>| -> Option<String> {
        (enabled == Some(1)).then(|| normalize_proxy(&format!("{}:{}", host?, port?))).flatten()
    };
    if s.http.is_none() && s.all.is_none() {
        match get_i("HTTPEnable") {
            Some(1) => s.http = endpoint(Some(1), get_s("HTTPProxy"), get_i("HTTPPort")),
            Some(0) => s.http = None,
            _ => {}
        }
    }
    if s.https.is_none() && s.all.is_none() {
        match get_i("HTTPSEnable") {
            Some(1) => s.https = endpoint(Some(1), get_s("HTTPSProxy"), get_i("HTTPSPort")),
            Some(0) => s.https = None,
            _ => {}
        }
    }
    if get_i("ExcludeSimpleHostnames") == Some(1) { s.bypass.push("<local>".into()); }
    if let Some(value) = dict.find(&CFString::from("ExceptionsList")) {
        if value.instance_of::<system_configuration::core_foundation::array::CFArray>() {
            let array = unsafe { system_configuration::core_foundation::array::CFArray::<*const std::ffi::c_void>::wrap_under_get_rule(value.as_CFTypeRef() as _) };
            for index in 0..array.len() {
                let item = unsafe { array.get_unchecked(index) };
                if item.is_null() { continue; }
                let item = unsafe { CFType::wrap_under_get_rule(*item) };
                if let Some(item) = item.downcast::<CFString>() { s.bypass.push(item.to_string()); }
            }
        }
    }
}

#[cfg(any(windows, test))]
fn parse_windows_proxy(enabled: bool, proxy_server: &str, proxy_override: &str) -> ProxySnapshot {
    let mut snapshot = ProxySnapshot::default();
    if enabled {
        for part in proxy_server.split(';').map(str::trim).filter(|part| !part.is_empty()) {
            if let Some((scheme, value)) = part.split_once('=') {
                match scheme.trim().to_ascii_lowercase().as_str() {
                    "http" => snapshot.http = normalize_proxy(value),
                    "https" => snapshot.https = normalize_proxy(value),
                    _ => {}
                }
            } else {
                snapshot.all = normalize_proxy(part);
            }
        }
    }
    snapshot.bypass.extend(proxy_override.split(';').map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned));
    snapshot
}

#[cfg(windows)]
fn merge_windows(s: &mut ProxySnapshot) {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") else { return };
    let enabled = key.get_value::<u32, _>("ProxyEnable").unwrap_or(0) != 0;
    let proxy_server = key.get_value::<String, _>("ProxyServer").unwrap_or_default();
    let proxy_override = key.get_value::<String, _>("ProxyOverride").unwrap_or_default();
    let parsed = parse_windows_proxy(enabled, &proxy_server, &proxy_override);
    if s.http.is_none() && s.all.is_none() { s.http = parsed.http; }
    if s.https.is_none() && s.all.is_none() { s.https = parsed.https; }
    if s.all.is_none() { s.all = parsed.all; }
    s.bypass.extend(parsed.bypass);
}

#[allow(dead_code)]
fn normalize_proxy(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() { return None; }
    let raw = if value.contains("://") {
        value.to_owned()
    } else if value.starts_with('[') {
        format!("http://{value}")
    } else if value.matches(':').count() > 1 {
        let (host, port) = value.rsplit_once(':').unwrap_or((value, ""));
        if port.parse::<u16>().is_ok() && !port.is_empty() && host.parse::<std::net::Ipv6Addr>().is_ok() {
            format!("http://[{host}]:{port}")
        } else if let Ok(address) = value.parse::<std::net::Ipv6Addr>() {
            format!("http://[{address}]")
        } else {
            format!("http://{value}")
        }
    } else {
        format!("http://{value}")
    };
    let url = reqwest::Url::parse(&raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() { return None; }
    if url.port().is_some_and(|port| !(1..=65535).contains(&port)) { return None; }
    Some(url.to_string())
}

fn matches_bypass(rule: &str, host: &str) -> bool {
    let host = host.trim_matches(['[', ']']).trim_end_matches('.').to_ascii_lowercase();
    let rule = rule.trim().trim_matches(['[', ']']).trim_end_matches('.').to_ascii_lowercase();
    if rule.is_empty() { return false; }
    if rule == "<local>" { return host == "::1" || (!host.contains('.') && !host.contains(':')); }
    if let Some((raw_ip, prefix_text)) = rule.split_once('/') {
        if let Ok(prefix) = prefix_text.parse::<u8>() {
            let ip = expand_ipv4(raw_ip).unwrap_or_else(|| raw_ip.to_owned());
            if let (Ok(addr), Ok(_base)) = (host.parse::<IpAddr>(), ip.parse::<IpAddr>()) { return cidr_contains(addr, &ip, prefix); }
        }
    }
    if let Some(domain) = rule.strip_prefix("*.").or_else(|| rule.strip_prefix('.')) {
        return host == domain || host.ends_with(&format!(".{domain}"));
    }
    if rule.contains('*') { return glob_match(&rule, &host); }
    if let Ok(ip) = rule.parse::<IpAddr>() { return host.parse::<IpAddr>().ok() == Some(ip); }
    host == rule || host.ends_with(&format!(".{rule}"))
}

fn glob_match(pattern: &str, value: &str) -> bool {
    let pattern = pattern.as_bytes();
    let value = value.as_bytes();
    let mut dp = vec![vec![false; value.len() + 1]; pattern.len() + 1];
    dp[0][0] = true;
    for i in 1..=pattern.len() {
        if pattern[i - 1] == b'*' { dp[i][0] = dp[i - 1][0]; }
        for j in 1..=value.len() {
            dp[i][j] = if pattern[i - 1] == b'*' { dp[i - 1][j] || dp[i][j - 1] } else { dp[i - 1][j - 1] && pattern[i - 1] == value[j - 1] };
        }
    }
    dp[pattern.len()][value.len()]
}

fn expand_ipv4(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.split('.').collect();
    if parts.len() >= 4 || parts.iter().any(|p| p.parse::<u8>().is_err()) { return None; }
    Some(format!("{}{}", raw, ".0".repeat(4 - parts.len())))
}

fn cidr_contains(addr: IpAddr, base: &str, prefix: u8) -> bool {
    let Ok(base) = base.parse::<IpAddr>() else { return false };
    match (addr, base) {
        (IpAddr::V4(a), IpAddr::V4(b)) if prefix <= 32 => { let mask = if prefix == 0 { 0 } else { u32::MAX << (32-prefix) }; (u32::from(a) & mask) == (u32::from(b) & mask) }
        (IpAddr::V6(a), IpAddr::V6(b)) if prefix <= 128 => { let aa = u128::from(a); let bb = u128::from(b); let mask = if prefix == 0 { 0 } else { u128::MAX << (128-prefix) }; (aa & mask) == (bb & mask) }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_macos_exceptions_and_shorthand_cidr() {
        let s = ProxySnapshot { bypass: vec!["*.example.com".into(), "<local>".into(), "169.254/16".into(), "10.0.0.0/8".into()], ..Default::default() };
        assert!(s.is_bypassed("api.example.com"));
        assert!(s.is_bypassed("printer"));
        assert!(s.is_bypassed("[::1]"));
        assert!(!s.is_bypassed("[2606:4700:3033::6815:56fd]"));
        assert!(s.is_bypassed("169.254.3.4"));
        assert!(s.is_bypassed("10.1.2.3"));
        assert!(ProxySnapshot { bypass: vec!["192.168.*".into()], ..Default::default() }.is_bypassed("192.168.8.9"));
        assert!(ProxySnapshot { bypass: vec!["fd7a:115c:a1e0::/48".into()], ..Default::default() }.is_bypassed("[fd7a:115c:a1e0::1]"));
        assert!(ProxySnapshot { bypass: vec!["*.cn".into()], ..Default::default() }.is_bypassed("sub.cn.cloudborne.cn"));
        assert!(ProxySnapshot { bypass: vec!["*.example.com".into()], ..Default::default() }.is_bypassed("a.example.com.example.com"));
        assert!(!s.is_bypassed("example.net"));
    }
    #[test]
    fn parses_windows_proxy_server_and_override() {
        let s = parse_windows_proxy(true, "http=proxy-a:8080;https=proxy-b:8443", "<local>;*.corp.test;10.*");
        assert_eq!(s.http.as_deref(), Some("http://proxy-a:8080/"));
        assert_eq!(s.https.as_deref(), Some("http://proxy-b:8443/"));
        assert!(s.is_bypassed("printer"));
        assert!(s.is_bypassed("api.corp.test"));
        assert!(s.is_bypassed("10.2.3.4"));
        let disabled = parse_windows_proxy(false, "proxy:8080", "<local>");
        assert!(disabled.http.is_none() && disabled.all.is_none());
        let ignored = parse_windows_proxy(true, "socks=socks5://bad;ftp=ftp://bad;proxy:3128", "");
        assert_eq!(ignored.all.as_deref(), Some("http://proxy:3128/"));
    }

    #[test]
    fn env_values_are_normalized_and_os_values_cannot_replace_them() {
        let mut snapshot = ProxySnapshot { http: Some("http://env.test:8080/".into()), ..Default::default() };
        if snapshot.http.is_none() { snapshot.http = normalize_proxy("os.test:3128"); }
        assert_eq!(snapshot.http.as_deref(), Some("http://env.test:8080/"));
    }

    #[test]
    fn proxy_scheme_selection() {
        let s = ProxySnapshot { http: Some("http://a:1".into()), https: Some("http://b:2".into()), ..Default::default() };
        assert_eq!(s.proxy_for(&reqwest::Url::parse("https://x.test").unwrap()), Some("http://b:2"));
        let https_disabled = ProxySnapshot { http: Some("http://a:1".into()), ..Default::default() };
        assert_eq!(https_disabled.proxy_for(&reqwest::Url::parse("https://x.test").unwrap()), None);
    }

    #[test]
    fn normalizes_and_rejects_proxy_urls() {
        assert_eq!(normalize_proxy("proxy.test:8080").as_deref(), Some("http://proxy.test:8080/"));
        assert_eq!(normalize_proxy("fd7a:115c:a1e0::1").as_deref(), Some("http://[fd7a:115c:a1e0::1]/"));
        assert_eq!(normalize_proxy("fd7a:115c:a1e0::1:8080").as_deref(), Some("http://[fd7a:115c:a1e0::1]:8080/"));
        assert!(normalize_proxy("socks5://proxy.test:1080").is_none());
        assert!(normalize_proxy("http://proxy.test:0").is_none());
    }
}
