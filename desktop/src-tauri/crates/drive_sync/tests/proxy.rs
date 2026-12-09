use drive_sync::proxy::{Way, pick};

const H: &str = "www.googleapis.com";

fn http(host: &str, port: u16) -> Way {
    Way::Http { host: host.to_owned(), port }
}

#[test]
fn no_proxy_set_is_a_direct_connection() {
    assert_eq!(pick("", "", H), Way::Direct);
    assert_eq!(pick("  ", "", H), Way::Direct);
}

#[test]
fn one_proxy_for_every_scheme_is_followed_through_a_tunnel() {
    assert_eq!(pick("proxy.example:8080", "", H), http("proxy.example", 8080));
    assert_eq!(pick("http://proxy.example:3128", "", H), http("proxy.example", 3128));
    assert_eq!(pick("10.0.0.1:80; 10.0.0.2:81", "", H), http("10.0.0.1", 80));
    assert_eq!(pick("proxy.example", "", H), http("proxy.example", 80));
}

#[test]
fn per_scheme_settings_use_the_https_one_and_never_socks() {
    assert_eq!(pick("http=a.example:1;https=b.example:2", "", H), http("b.example", 2));
    assert_eq!(pick("https=b.example:2;socks=s.example:1080", "", H), http("b.example", 2));
    // the http= entry is for http addresses only, as Windows reads it
    assert_eq!(pick("http=a.example:1", "", H), Way::Direct);
    // only SOCKS offered: no way the app takes (it never uses SOCKS)
    assert_eq!(pick("socks=s.example:1080", "", H), Way::None);
    assert_eq!(pick("socks5://s.example:1080", "", H), Way::None);
    assert_eq!(pick("https://tls-proxy.example:443", "", H), Way::None);
}

#[test]
fn the_bypass_list_sends_matching_hosts_direct() {
    assert_eq!(pick("p.example:8080", "*.googleapis.com", H), Way::Direct);
    assert_eq!(pick("p.example:8080", "intranet;WWW.GOOGLEAPIS.COM", H), Way::Direct);
    assert_eq!(pick("p.example:8080", "*google*", H), Way::Direct);
    // <local> is a host name without a dot, which Google's hosts never are
    assert_eq!(pick("p.example:8080", "<local>", H), http("p.example", 8080));
    assert_eq!(pick("p.example:8080", "*.example.com; 10.*", H), http("p.example", 8080));
    assert_eq!(pick("p.example:8080", "googleapis.com", H), http("p.example", 8080));
}

#[test]
fn a_broken_setting_is_no_way_rather_than_a_guess() {
    assert_eq!(pick("p.example:notaport", "", H), Way::None);
    assert_eq!(pick("user:pw@p.example:8080", "", H), Way::None);
    assert_eq!(pick(":8080", "", H), Way::None);
}
