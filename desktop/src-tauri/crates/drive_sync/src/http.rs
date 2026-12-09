//! The one door to the network. Every request is checked against the route table again here (the callers check it
//! first), then sent with ureq over rustls: https only, no redirect followed, statuses returned rather than raised,
//! Google's roots only (roots.rs), and the Windows proxy setting followed through a CONNECT tunnel (proxy.rs).

use crate::proxy::{self, Way};
use crate::routes::{Request, route};
use std::sync::Mutex;
use std::time::Duration;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Why nothing came back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetFail {
    /// no connection, a proxy not answering, a timeout, no way the app may take
    Offline,
    /// the far end showed a certificate that isn't under Google's roots: nothing of the request was sent
    NotGoogle,
    /// the proxy answered the tunnel with 407: it wants a password, which is never given
    ProxyPassword,
    /// anything else, a request outside the table included
    Other,
}

pub trait Http: Send + Sync {
    fn send(&self, req: &Request) -> Result<Response, NetFail>;
}

/// The largest answer read (a sealed file is far smaller; this only bounds a broken or hostile answer).
const MAX_BODY: u64 = 256 * 1024 * 1024;

type WayFor = Box<dyn Fn(&str) -> Way + Send + Sync>;

pub struct UreqHttp {
    way_for: WayFor,
    roots: RootCerts,
    /// one agent per way out, so connections are reused until the proxy setting changes
    agent: Mutex<Option<(Way, ureq::Agent)>>,
}

impl UreqHttp {
    /// `way_for` says how a request to a URL leaves the PC; `roots` what to trust.
    pub fn new(way_for: WayFor, roots: RootCerts) -> UreqHttp {
        UreqHttp { way_for, roots, agent: Mutex::new(None) }
    }

    /// The app's own: the Windows proxy setting at each request, Google's roots until they lapse.
    pub fn system() -> UreqHttp {
        UreqHttp::new(Box::new(proxy::system), crate::roots::trusted_now())
    }

    fn agent(&self, way: &Way) -> Result<ureq::Agent, NetFail> {
        let mut held = self.agent.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((w, a)) = held.as_ref()
            && w == way
        {
            return Ok(a.clone());
        }
        let proxy = match way {
            Way::Direct => None,
            Way::Http { host, port } => {
                Some(ureq::Proxy::builder(ureq::ProxyProtocol::Http).host(host).port(*port).build().map_err(|_| NetFail::Offline)?)
            }
            Way::None => return Err(NetFail::Offline),
        };
        let tls = TlsConfig::builder().provider(TlsProvider::Rustls).root_certs(self.roots.clone()).build();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .https_only(true)
            .proxy(proxy)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(180)))
            .user_agent("daily-commit")
            .tls_config(tls)
            .build()
            .into();
        *held = Some((way.clone(), agent.clone()));
        Ok(agent)
    }
}

impl Http for UreqHttp {
    fn send(&self, req: &Request) -> Result<Response, NetFail> {
        if route(req).is_none() {
            return Err(NetFail::Other);
        }
        let url = req.url();
        let agent = self.agent(&(self.way_for)(&url))?;
        let mut b = ureq::http::Request::builder().method(req.method.as_str()).uri(&url);
        for (k, v) in &req.headers {
            b = b.header(k.as_str(), v.as_str());
        }
        let answer = if req.body.is_empty() && matches!(req.method.as_str(), "GET" | "DELETE") {
            agent.run(b.body(()).map_err(|_| NetFail::Other)?)
        } else {
            agent.run(b.body(req.body.clone()).map_err(|_| NetFail::Other)?)
        };
        let mut r = answer.map_err(|e| classify(&e))?;
        let status = r.status().as_u16();
        let body = r.body_mut().with_config().limit(MAX_BODY).read_to_vec().map_err(|e| classify(&e))?;
        Ok(Response { status, body })
    }
}

/// What a ureq failure means for the page.
pub fn classify(e: &ureq::Error) -> NetFail {
    use ureq::Error as E;
    match e {
        E::ConnectProxyFailed(reason) => {
            if reason.contains(" 407/") || reason.contains(" 407 ") { NetFail::ProxyPassword } else { NetFail::Offline }
        }
        E::Rustls(r) => tls(r),
        E::Io(io) => match io.get_ref().and_then(|inner| inner.downcast_ref::<rustls::Error>()) {
            Some(r) => tls(r),
            None => NetFail::Offline,
        },
        E::HostNotFound | E::Timeout(_) | E::ConnectionFailed => NetFail::Offline,
        _ => NetFail::Other,
    }
}

fn tls(e: &rustls::Error) -> NetFail {
    match e {
        rustls::Error::InvalidCertificate(_) | rustls::Error::NoCertificatesPresented => NetFail::NotGoogle,
        _ => NetFail::Offline,
    }
}
