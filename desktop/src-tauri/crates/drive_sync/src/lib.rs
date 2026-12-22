//! The PC's one network part (Task 7.3; design §7.4, §9.3): Google sign-in in the system browser and the Drive calls,
//! nothing else. Every request is a row of `routes::ROUTES` on www.googleapis.com or oauth2.googleapis.com, sent by
//! `http::UreqHttp` (Google's roots only, the Windows proxy through a tunnel only). The release check refuses an HTTP
//! or TLS crate reached from anywhere but this crate.

pub mod door;
pub mod drive;
pub mod error;
pub mod http;
pub mod oauth;
pub mod proxy;
pub mod roots;
pub mod routes;
