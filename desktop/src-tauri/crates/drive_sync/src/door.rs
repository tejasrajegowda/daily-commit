//! The one door to the PC's `Drive`: one call at a time, and a lock that is never overtaken. A call can wait minutes on
//! the network, and calls waiting for their turn come in no set order, so a lock is counted the moment it is asked for,
//! without waiting: whoever has the `Drive` next, or has it now, drops every token first. A call asked before a lock
//! never runs, answers or is tried again after it.

use crate::drive::Drive;
use crate::error::Kind;
use crate::oauth::{self, Purpose, Secret};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub struct Door {
    drive: Mutex<Drive>,
    /// how many locks were asked for; the `Drive` knows how many it has dropped its tokens for
    locks: Arc<AtomicU64>,
}

impl Door {
    pub fn new(drive: Drive) -> Door {
        let locks = drive.locks();
        Door { drive: Mutex::new(drive), locks }
    }

    /// Where the count of locks stands: taken when a call is asked for, and handed to `call` or `sign_in`.
    pub fn now(&self) -> u64 {
        self.locks.load(Ordering::SeqCst)
    }

    /// The `Drive`, with every lock asked for so far carried out.
    fn held(&self) -> MutexGuard<'_, Drive> {
        let mut d = self.drive.lock().unwrap_or_else(|e| e.into_inner());
        d.settle();
        d
    }

    /// One call, in its turn. A lock since `asked` refuses it: before it runs, or with what it got dropped. Never
    /// `auth`, which would have the page offer a sign-in while locked.
    pub fn call<T>(&self, asked: u64, run: impl FnOnce(&mut Drive) -> Result<T, Kind>) -> Result<T, Kind> {
        let mut d = self.held();
        if self.now() != asked {
            return Err(Kind::Refused);
        }
        let answer = run(&mut d);
        if d.settle() || self.now() != asked {
            return Err(Kind::Refused);
        }
        answer
    }

    /// The record locked: counted at once, never waiting for a call that is out on the network.
    pub fn ask_lock(&self) {
        self.locks.fetch_add(1, Ordering::SeqCst);
    }

    /// The record locked: counted at once, then every token dropped as soon as the call out now (if any) comes back.
    pub fn lock(&self) {
        self.ask_lock();
        drop(self.held());
    }

    /// The whole sign-in, waiting in the browser without holding the `Drive`; a lock since `asked` ends the wait and
    /// drops what it got. Answers the refresh token to be kept sealed.
    pub fn sign_in(&self, asked: u64, purpose: &Purpose, wait: Duration, open: &mut dyn FnMut(&str) -> Result<(), Kind>) -> Result<Secret, Kind> {
        let (http, client) = {
            let d = self.held();
            (d.http(), d.client())
        };
        let client = client.ok_or(Kind::Refused)?;
        let tokens = oauth::sign_in_with(http.as_ref(), &client, purpose, wait, &|| self.now() != asked, open)?;
        self.call(asked, |d| d.signed_in(purpose, tokens))
    }
}
