//! Why a call failed, as the page's `DriveError` names it (src/sync/engine/transport.ts).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// no connection, or no way out the app may take
    Offline,
    /// the grant is gone or never given: sync needs the Google account again
    Auth,
    /// Drive is full
    Quota,
    /// no such file
    Missing,
    /// Google's side failed, three times
    Server,
    /// anything else (an answer of the wrong shape, a request outside the table)
    Refused,
    /// the network showed a certificate that isn't Google's: nothing was sent (D-52a)
    Inspected,
    /// the network's proxy asked for a password, which the app never gives: nothing was sent
    ProxyPassword,
}

impl Kind {
    pub fn id(self) -> &'static str {
        match self {
            Kind::Offline => "offline",
            Kind::Auth => "auth",
            Kind::Quota => "quota",
            Kind::Missing => "missing",
            Kind::Server => "server",
            Kind::Refused => "refused",
            Kind::Inspected => "inspected",
            Kind::ProxyPassword => "proxy-password",
        }
    }
}
