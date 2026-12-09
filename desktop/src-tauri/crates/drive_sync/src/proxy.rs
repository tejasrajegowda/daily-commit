//! The way out to Google (D-52 REVISED, design §7.6, §9.3): the Windows proxy setting is followed, through a CONNECT
//! tunnel only, read at each request. A plain proxy then relays the encrypted connection and sees the host name and
//! the sizes, nothing inside; the Google-only roots and the one-host routes are as strict as without one. SOCKS and
//! TLS-to-the-proxy are never used, and no proxy password is ever asked for or kept.
//!
//! Where the setting is a PAC file or automatic detection, Windows' own WinHTTP auto-proxy service fetches and runs it
//! (`WINHTTP_AUTOPROXY_RUN_OUTPROCESS_ONLY`); the app's process never fetches it.

/// How a request leaves the PC.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Way {
    Direct,
    /// an HTTP proxy, asked for a CONNECT tunnel to the Google host
    Http { host: String, port: u16 },
    /// the setting offers no way the app takes (SOCKS only, a broken entry): the call is offline
    None,
}

/// The way for an https request to `host`, from Windows' proxy list and bypass list (as WinHTTP gives them).
pub fn pick(proxy: &str, bypass: &str, host: &str) -> Way {
    if bypassed(bypass, host) {
        return Way::Direct;
    }
    let entries: Vec<&str> = proxy.split([';', ' ', '\t', '\r', '\n']).map(str::trim).filter(|e| !e.is_empty()).collect();
    if entries.is_empty() {
        return Way::Direct;
    }
    // a per-scheme list: the https= entry; else entries without a scheme apply to every address
    let scheme = |e: &str| e.split_once('=').map(|(s, _)| s.trim().to_ascii_lowercase());
    let chosen: Vec<&str> = if entries.iter().any(|e| scheme(e).is_some()) {
        let https: Vec<&str> = entries.iter().filter(|e| scheme(e).as_deref() == Some("https")).map(|e| e.split_once('=').unwrap().1.trim()).collect();
        let plain: Vec<&str> = entries.iter().filter(|e| scheme(e).is_none()).copied().collect();
        if !https.is_empty() {
            https
        } else if !plain.is_empty() {
            plain
        } else if entries.iter().all(|e| matches!(scheme(e).as_deref(), Some("http") | Some("ftp"))) {
            // proxies for other schemes only: https goes direct, as Windows does
            return Way::Direct;
        } else {
            return Way::None;
        }
    } else {
        entries
    };
    chosen.first().map_or(Way::None, |e| parse(e))
}

/// `host[:port]` or `http://host[:port]`; anything with credentials, another scheme or a bad port is no way.
fn parse(entry: &str) -> Way {
    let rest = match entry.split_once("://") {
        Some((s, r)) if s.eq_ignore_ascii_case("http") => r,
        Some(_) => return Way::None,
        None => entry,
    };
    let rest = rest.trim_end_matches('/');
    if rest.contains(['@', '/', '?', '#']) {
        return Way::None;
    }
    let (host, port) = match rest.rsplit_once(':') {
        Some((h, p)) => match p.parse::<u16>() {
            Ok(p) if p > 0 => (h, p),
            _ => return Way::None,
        },
        None => (rest, 80),
    };
    let ok = !host.is_empty() && host.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_' | b'[' | b']' | b':'));
    if ok { Way::Http { host: host.to_owned(), port } } else { Way::None }
}

fn bypassed(bypass: &str, host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    bypass.split([';', ' ', ',', '\t', '\r', '\n']).map(str::trim).filter(|e| !e.is_empty()).any(|e| {
        let e = e.to_ascii_lowercase();
        if e == "<local>" { !host.contains('.') } else { glob(e.as_bytes(), host.as_bytes()) }
    })
}

/// `*` matches any run of characters; everything else itself.
fn glob(p: &[u8], s: &[u8]) -> bool {
    match p.split_first() {
        None => s.is_empty(),
        Some((b'*', rest)) => (0..=s.len()).any(|i| glob(rest, &s[i..])),
        Some((c, rest)) => s.first() == Some(c) && glob(rest, &s[1..]),
    }
}

/// The way Windows' setting gives for this https URL now.
#[cfg(windows)]
pub fn system(url: &str) -> Way {
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Networking::WinHttp::*;

    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    // SAFETY: reads a NUL-terminated wide string WinHTTP allocated (or none).
    let text = |p: *mut u16| -> String {
        if p.is_null() {
            return String::new();
        }
        unsafe {
            let mut n = 0;
            while *p.add(n) != 0 {
                n += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
        }
    };
    let free = |p: *mut u16| {
        if !p.is_null() {
            // SAFETY: WinHTTP allocates these with GlobalAlloc and leaves freeing them to the caller.
            unsafe { GlobalFree(p.cast()) };
        }
    };
    let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();

    let mut cfg = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    // SAFETY: cfg is a valid out struct; on success its strings are ours to free.
    if unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut cfg) } == 0 {
        return Way::Direct;
    }
    let (manual, manual_bypass, pac) = (text(cfg.lpszProxy), text(cfg.lpszProxyBypass), text(cfg.lpszAutoConfigUrl));
    let auto = cfg.fAutoDetect != 0 || !pac.is_empty();
    let mut way = None;
    if auto {
        let agent = wide("daily-commit");
        // SAFETY: a session handle only for asking the proxy question; it opens no connection itself.
        let session = unsafe { WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_NO_PROXY, std::ptr::null(), std::ptr::null(), 0) };
        if !session.is_null() {
            let pac_w = wide(&pac);
            let mut opts = WINHTTP_AUTOPROXY_OPTIONS::default();
            opts.dwFlags = WINHTTP_AUTOPROXY_RUN_OUTPROCESS_ONLY
                | if cfg.fAutoDetect != 0 { WINHTTP_AUTOPROXY_AUTO_DETECT } else { 0 }
                | if pac.is_empty() { 0 } else { WINHTTP_AUTOPROXY_CONFIG_URL };
            opts.dwAutoDetectFlags = if cfg.fAutoDetect != 0 { WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A } else { 0 };
            opts.lpszAutoConfigUrl = if pac.is_empty() { std::ptr::null() } else { pac_w.as_ptr() };
            opts.fAutoLogonIfChallenged = 0;
            let url_w = wide(url);
            let mut info = WINHTTP_PROXY_INFO::default();
            // SAFETY: all pointers valid for the call; on success info's strings are ours to free.
            if unsafe { WinHttpGetProxyForUrl(session, url_w.as_ptr(), &mut opts, &mut info) } != 0 {
                way = Some(if info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY {
                    pick(&text(info.lpszProxy), &text(info.lpszProxyBypass), &host)
                } else {
                    Way::Direct
                });
                free(info.lpszProxy);
                free(info.lpszProxyBypass);
            }
            // SAFETY: the handle WinHttpOpen gave.
            unsafe { WinHttpCloseHandle(session) };
        }
    }
    free(cfg.lpszProxy);
    free(cfg.lpszProxyBypass);
    free(cfg.lpszAutoConfigUrl);
    // a PAC or detection that gave nothing falls back to the manual setting, as Windows does
    way.unwrap_or_else(|| pick(&manual, &manual_bypass, &host))
}

#[cfg(not(windows))]
pub fn system(_url: &str) -> Way {
    Way::Direct
}
