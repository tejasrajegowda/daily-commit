//! A Google stand-in for the tests: it records every request and answers from a script, so no test reaches the
//! network. Every request it gets must already be a row of the route table, or the test fails.
#![allow(dead_code)]

use drive_sync::http::{Http, NetFail, Response};
use drive_sync::routes::{Request, route};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

pub type Answer = Result<Response, NetFail>;

#[derive(Clone, Default)]
pub struct FakeHttp {
    pub sent: Arc<Mutex<Vec<Request>>>,
    script: Arc<Mutex<VecDeque<Answer>>>,
}

impl FakeHttp {
    pub fn new() -> FakeHttp {
        FakeHttp::default()
    }

    pub fn then(&self, a: Answer) -> &FakeHttp {
        self.script.lock().unwrap().push_back(a);
        self
    }

    pub fn ok(&self, status: u16, body: &str) -> &FakeHttp {
        self.then(Ok(Response { status, body: body.as_bytes().to_vec() }))
    }

    pub fn sent(&self) -> Vec<Request> {
        self.sent.lock().unwrap().clone()
    }

    pub fn left(&self) -> usize {
        self.script.lock().unwrap().len()
    }
}

impl Http for FakeHttp {
    fn send(&self, req: &Request) -> Result<Response, NetFail> {
        assert!(route(req).is_some(), "sent a request outside the route table: {} {} {}", req.host, req.method, req.path);
        self.sent.lock().unwrap().push(req.clone());
        self.script.lock().unwrap().pop_front().unwrap_or_else(|| panic!("no answer scripted for {} {}", req.method, req.path))
    }
}

/// The form fields of a request body.
pub fn form(r: &Request) -> Vec<(String, String)> {
    url::form_urlencoded::parse(&r.body).into_owned().collect()
}

pub fn field(r: &Request, name: &str) -> Option<String> {
    form(r).into_iter().find(|(k, _)| k == name).map(|(_, v)| v)
}

pub fn header<'a>(r: &'a Request, name: &str) -> Option<&'a str> {
    r.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

pub fn token_json(access: &str, refresh: Option<&str>) -> String {
    match refresh {
        Some(r) => format!(r#"{{"access_token":"{access}","expires_in":3599,"refresh_token":"{r}","scope":"x","token_type":"Bearer"}}"#),
        None => format!(r#"{{"access_token":"{access}","expires_in":3599,"scope":"x","token_type":"Bearer"}}"#),
    }
}
