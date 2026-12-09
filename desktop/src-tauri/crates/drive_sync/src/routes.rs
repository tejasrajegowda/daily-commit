//! Every request the PC can send, one row each (0.3.0 ask A8): the same Drive rows as the phone's `DriveCore.ROUTES`
//! (method, exact path with `{id}` for one file id, the query keys it takes), plus the one token row at Google's OAuth
//! host. A request is matched on its path exactly as built, never by prefix, and nothing outside the table is sent.
//! There is no revoke row (Ruling T0-6): no code path can end Google's grant.

/// The two hosts the app itself contacts. The system browser opens accounts.google.com, never the app.
pub const DRIVE_HOST: &str = "www.googleapis.com";
pub const OAUTH_HOST: &str = "oauth2.googleapis.com";
pub const HOSTS: [&str; 2] = [DRIVE_HOST, OAUTH_HOST];

pub const APPDATA: &str = "appDataFolder";
pub const LIST_FIELDS: &str = "nextPageToken,files(id,name,size)";

/// What a query key's value must be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Q {
    /// exactly this
    Is(&'static str),
    /// any value, and the key must be there
    Any,
    /// any value, and the key may be left out
    Optional,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Route {
    pub host: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub query: &'static [(&'static str, Q)],
}

/// The table. 0.3.0 adds its rows here.
pub static ROUTES: &[Route] = &[
    Route {
        host: DRIVE_HOST,
        method: "GET",
        path: "/drive/v3/files",
        query: &[("spaces", Q::Is(APPDATA)), ("pageSize", Q::Is("1000")), ("fields", Q::Is(LIST_FIELDS)), ("pageToken", Q::Optional)],
    },
    Route {
        host: DRIVE_HOST,
        method: "GET",
        path: "/drive/v3/files/generateIds",
        query: &[("count", Q::Any), ("space", Q::Is(APPDATA)), ("type", Q::Is("files"))],
    },
    Route { host: DRIVE_HOST, method: "POST", path: "/upload/drive/v3/files", query: &[("uploadType", Q::Is("multipart")), ("fields", Q::Is("id"))] },
    Route { host: DRIVE_HOST, method: "PATCH", path: "/upload/drive/v3/files/{id}", query: &[("uploadType", Q::Is("media")), ("fields", Q::Is("id"))] },
    Route { host: DRIVE_HOST, method: "GET", path: "/drive/v3/files/{id}", query: &[("alt", Q::Is("media"))] },
    Route { host: DRIVE_HOST, method: "DELETE", path: "/drive/v3/files/{id}", query: &[] },
    // the code exchange and the refresh, both a form POST
    Route { host: OAUTH_HOST, method: "POST", path: "/token", query: &[] },
];

/// The methods a request may carry (ureq sends PATCH itself, so the phone's method override is never used here).
const METHODS: [&str; 4] = ["GET", "POST", "PATCH", "DELETE"];

/// One request: host, method, a path, the query in order, headers, and a body (empty for none).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub host: String,
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn new(host: &str, method: &str, path: impl Into<String>, query: &[(&str, &str)]) -> Request {
        Request {
            host: host.to_owned(),
            method: method.to_owned(),
            path: path.into(),
            query: query.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    pub fn header(mut self, name: &str, value: impl Into<String>) -> Request {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub fn body(mut self, body: Vec<u8>) -> Request {
        self.body = body;
        self
    }

    /// `https://` + host + path + the query, each value percent-encoded.
    pub fn url(&self) -> String {
        let mut u = format!("https://{}{}", self.host, self.path);
        for (i, (k, v)) in self.query.iter().enumerate() {
            u.push(if i == 0 { '?' } else { '&' });
            u.push_str(k);
            u.push('=');
            u.push_str(&encode(v));
        }
        u
    }
}

/// A Drive file id: what generateIds gives and every `{id}` segment must be.
pub fn good_id(id: &str) -> bool {
    (1..=200).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// The row of the table this request is, or none. The path must already be normal (no empty, "." or ".." segment,
/// no escape, no query or fragment in it), each query key appears once, and the method override is never accepted.
pub fn route(r: &Request) -> Option<&'static Route> {
    let p = r.path.as_str();
    if !p.starts_with('/') || p.contains(['%', '?', '#', '\\']) {
        return None;
    }
    let parts: Vec<&str> = p[1..].split('/').collect();
    if parts.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return None;
    }
    if !METHODS.contains(&r.method.as_str()) {
        return None;
    }
    if r.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("x-http-method-override") || k.eq_ignore_ascii_case("host")) {
        return None;
    }
    ROUTES.iter().find(|route| matches(route, r, &parts))
}

fn matches(route: &Route, r: &Request, parts: &[&str]) -> bool {
    if route.host != r.host || route.method != r.method {
        return false;
    }
    let want: Vec<&str> = route.path[1..].split('/').collect();
    if want.len() != parts.len() || !want.iter().zip(parts).all(|(w, p)| if *w == "{id}" { good_id(p) } else { w == p }) {
        return false;
    }
    let mut seen: Vec<&str> = Vec::new();
    for (k, v) in &r.query {
        let Some((_, q)) = route.query.iter().find(|(name, _)| name == k) else { return false };
        if seen.contains(&k.as_str()) {
            return false;
        }
        seen.push(k);
        if let Q::Is(fixed) = q
            && fixed != v
        {
            return false;
        }
    }
    route.query.iter().all(|(name, q)| *q == Q::Optional || seen.contains(name))
}

/// Percent-encoding of a query value: unreserved characters as they are, every other byte of its UTF-8 as %XX.
pub fn encode(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    for b in v.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
