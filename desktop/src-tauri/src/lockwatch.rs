//! When the PC app locks (design §9.5; D-45): its window minimised or closed, Windows locked, asleep, signed out or
//! switched to another user, and five minutes without the keyboard or mouse. Never merely another window in front.
//!
//! The page does the locking (`src/device/desktop/lock.ts`): it is told with an event, saves what was typed, locks and
//! answers with `lock_done`. The shell keeps the last word: a page that doesn't answer in time is loaded anew, which
//! leaves nothing open, and a page that can't even be loaded anew ends with the app. A window being closed is hidden at
//! once and the app ends when the page has answered, or when its time is up.
//!
//! `Watch` is the whole decision, with no Windows in it. `hook` turns the window's messages into events, and one thread
//! runs the watch.

use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

/// Without input for this long, the app locks.
pub const IDLE_LIMIT_MS: u64 = 5 * 60 * 1000;
/// How long the page has to lock: its own cap on the snapshot is 3 s (`SNAPSHOT_CAP_MS`), and a sync push shares it.
pub const LEAVE_CAP_MS: u64 = 10_000;
/// Locked for want of input: how often the input is looked at, so the lock screen is there when the person is.
const IDLE_LOOK_MS: u64 = 500;
/// The longest the watch sleeps with nothing happening.
const LONGEST_WAIT_MS: u64 = 15_000;

/// What the page is told, as an event only its own listener knows (never page text, never an answer).
pub const TELL_LEAVE: &str = "window.dispatchEvent(new CustomEvent('dc-leave'))";
pub const TELL_RESUME: &str = "window.dispatchEvent(new CustomEvent('dc-resume'))";

/// What happened to the window, to Windows, or on the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Minimised,
    Restored,
    FocusLost,
    Focused,
    SessionLocked,
    SessionUnlocked,
    /// another user is in front, or the remote connection went
    Disconnected,
    Connected,
    Suspended,
    Resumed,
    /// Windows is shutting down or signing out
    Ending,
    NotEnding,
    /// the window's own close
    Closing,
    /// the page has locked
    LockDone,
    /// a page began to load: it comes up locked
    PageStarted,
    /// nothing happened: time went by
    Tick,
}

/// What the shell does about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    TellLeave,
    TellResume,
    /// the page is locked: nothing the shell held for it is kept
    Forget,
    /// the page didn't answer: load it anew
    Reload,
    Exit,
}

/// Whether the app locks at this event, given how long there has been no input.
pub fn should_lock(event: Event, idle_ms: u64) -> bool {
    use Event::*;
    matches!(event, Minimised | SessionLocked | Disconnected | Suspended | Ending | Closing) || idle_ms >= IDLE_LIMIT_MS
}

/// The watch: why the app is away now, and what is still expected of the page.
#[derive(Debug, Default)]
pub struct Watch {
    minimised: bool,
    session_locked: bool,
    disconnected: bool,
    asleep: bool,
    ending: bool,
    idle: bool,
    closing: bool,
    /// the page was told to leave, and not yet that the person is back
    told: bool,
    /// when the page must have answered (on the clock `on` is given)
    answer_by: Option<u64>,
    reloading: bool,
}

impl Watch {
    /// Away for a reason that ends with an event of its own.
    fn away(&self) -> bool {
        self.minimised || self.session_locked || self.disconnected || self.asleep || self.ending
    }

    pub fn on(&mut self, event: Event, idle_ms: u64, now_ms: u64) -> Vec<Act> {
        let mut acts = Vec::new();
        let slept = self.asleep;
        match event {
            Event::Minimised => self.minimised = true,
            Event::Restored => self.minimised = false,
            Event::SessionLocked => self.session_locked = true,
            Event::SessionUnlocked => self.session_locked = false,
            Event::Disconnected => self.disconnected = true,
            Event::Connected => self.disconnected = false,
            Event::Suspended => self.asleep = true,
            Event::Resumed => self.asleep = false,
            Event::Ending => self.ending = true,
            Event::NotEnding => self.ending = false,
            // the window in front of the person: whatever message went missing, Windows is unlocked and awake
            Event::Focused => {
                self.session_locked = false;
                self.disconnected = false;
                self.asleep = false;
                self.ending = false;
            }
            Event::LockDone | Event::PageStarted => {
                // either way the page is locked now; a new page never waits for what the last one was asked
                self.answer_by = None;
                self.reloading = false;
                if event == Event::LockDone {
                    acts.push(Act::Forget);
                }
                if self.closing {
                    acts.push(Act::Exit);
                }
                return acts;
            }
            Event::Closing | Event::FocusLost | Event::Tick => {}
        }
        if slept && !self.asleep && self.answer_by.is_some() {
            // the page slept too: its time starts again
            self.answer_by = Some(now_ms + LEAVE_CAP_MS);
        }
        self.idle = idle_ms >= IDLE_LIMIT_MS;

        if self.closing {
            // hidden and on its way out: nobody comes back to it
        } else if event == Event::Closing {
            self.closing = true;
            self.told = true;
            self.answer_by = Some(now_ms + LEAVE_CAP_MS);
            acts.push(Act::TellLeave);
        } else if !self.told && should_lock(event, idle_ms) {
            self.told = true;
            self.answer_by = Some(now_ms + LEAVE_CAP_MS);
            acts.push(Act::TellLeave);
        } else if self.told && !self.away() && !self.idle {
            self.told = false;
            acts.push(Act::TellResume);
        }

        if !self.asleep && self.answer_by.is_some_and(|by| now_ms >= by) {
            self.answer_by = None;
            if self.closing || self.reloading {
                acts.push(Act::Exit);
            } else {
                self.reloading = true;
                self.answer_by = Some(now_ms + LEAVE_CAP_MS);
                acts.push(Act::Reload);
            }
        }
        acts
    }

    /// How long until the watch must look again by itself.
    pub fn wait_ms(&self, idle_ms: u64, now_ms: u64) -> u64 {
        let look = if self.away() || self.closing {
            LONGEST_WAIT_MS
        } else if self.told {
            IDLE_LOOK_MS
        } else {
            IDLE_LIMIT_MS.saturating_sub(idle_ms).min(LONGEST_WAIT_MS)
        };
        let answer = self.answer_by.filter(|_| !self.asleep).map_or(LONGEST_WAIT_MS, |by| by.saturating_sub(now_ms));
        look.min(answer).max(1)
    }
}

/// Runs the watch until its events end. `idle_ms` reads how long there has been no input; `each_time` runs at every look.
pub fn run(events: &Receiver<Event>, idle_ms: impl Fn() -> u64, mut each_time: impl FnMut(), mut act: impl FnMut(Act)) {
    let started = Instant::now();
    let now = || started.elapsed().as_millis() as u64;
    let mut watch = Watch::default();
    loop {
        each_time();
        let event = match events.recv_timeout(Duration::from_millis(watch.wait_ms(idle_ms(), now()))) {
            Ok(event) => event,
            Err(RecvTimeoutError::Timeout) => Event::Tick,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        for a in watch.on(event, idle_ms(), now()) {
            act(a);
        }
    }
}

/// How long there has been no input, from two readings of Windows' 32-bit clock, which starts over every 49.7 days. A
/// last input that seems to come after now (one that arrived between the two readings) is no idle time at all.
pub fn idle_between(last_input: u32, now: u32) -> u64 {
    let gone = now.wrapping_sub(last_input);
    if gone > u32::MAX / 2 { 0 } else { u64::from(gone) }
}

#[cfg(windows)]
pub use on_windows::{idle_now, listen};

#[cfg(windows)]
mod on_windows {
    use super::{Event, Sender, idle_between};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::Power::RegisterSuspendResumeNotification;
    use windows_sys::Win32::System::RemoteDesktop::{NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification};
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DEVICE_NOTIFY_WINDOW_HANDLE, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMECRITICAL, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, SIZE_MAXIMIZED, SIZE_MINIMIZED,
        SIZE_RESTORED, WM_ACTIVATE, WM_ENDSESSION, WM_NCDESTROY, WM_POWERBROADCAST, WM_QUERYENDSESSION, WM_SIZE, WM_WTSSESSION_CHANGE, WTS_CONSOLE_CONNECT,
        WTS_CONSOLE_DISCONNECT, WTS_REMOTE_CONNECT, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
    };

    /// This hook's own number among the window's subclasses.
    const HOOK_ID: usize = 0x4443_4C57;

    /// What a window message says, if it is one the watch needs.
    pub(super) fn event_of(msg: u32, wparam: usize) -> Option<Event> {
        let low = (wparam & 0xFFFF) as u32;
        match msg {
            WM_SIZE => match wparam as u32 {
                SIZE_MINIMIZED => Some(Event::Minimised),
                SIZE_RESTORED | SIZE_MAXIMIZED => Some(Event::Restored),
                _ => None,
            },
            // the high half says the window is minimised: being the active one then puts nothing in front of anybody
            WM_ACTIVATE if low == 0 => Some(Event::FocusLost),
            WM_ACTIVATE if (wparam >> 16) & 0xFFFF == 0 => Some(Event::Focused),
            WM_WTSSESSION_CHANGE => match wparam as u32 {
                WTS_SESSION_LOCK => Some(Event::SessionLocked),
                WTS_SESSION_UNLOCK => Some(Event::SessionUnlocked),
                WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT => Some(Event::Disconnected),
                WTS_CONSOLE_CONNECT | WTS_REMOTE_CONNECT => Some(Event::Connected),
                _ => None,
            },
            WM_POWERBROADCAST => match wparam as u32 {
                PBT_APMSUSPEND => Some(Event::Suspended),
                PBT_APMRESUMESUSPEND | PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMECRITICAL => Some(Event::Resumed),
                _ => None,
            },
            WM_QUERYENDSESSION => Some(Event::Ending),
            WM_ENDSESSION => Some(if wparam == 0 { Event::NotEnding } else { Event::Ending }),
            _ => None,
        }
    }

    /// Hears the window's messages before the window does, passes on what the watch needs, and changes none of them.
    unsafe extern "system" fn hook(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, events: usize) -> LRESULT {
        let sender = events as *mut Sender<Event>;
        if let Some(event) = event_of(msg, wparam) {
            // SAFETY: `events` is the boxed sender `listen` gave this hook, freed only below, with the hook itself.
            let _ = unsafe { &*sender }.send(event);
        }
        if msg == WM_NCDESTROY {
            // SAFETY: the window's last message, on its own thread: the hook goes, and then what it was given.
            unsafe {
                RemoveWindowSubclass(hwnd, Some(hook), HOOK_ID);
                drop(Box::from_raw(sender));
            }
        }
        // SAFETY: the message goes on as it came.
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    /// Starts listening to the window (on its own thread). Answers a check to run again and again until it says true:
    /// Windows can refuse to tell of locking while it is still starting up.
    pub fn listen(window: *mut core::ffi::c_void, events: Sender<Event>) -> Result<impl FnMut() -> bool + Send + 'static, &'static str> {
        let hwnd: HWND = window;
        let sender = Box::into_raw(Box::new(events));
        // SAFETY: called on the window's thread; the hook owns `sender` from here on.
        if unsafe { SetWindowSubclass(hwnd, Some(hook), HOOK_ID, sender as usize) } == 0 {
            // SAFETY: the hook was never set, so the sender is still ours.
            drop(unsafe { Box::from_raw(sender) });
            return Err("the window can't be listened to");
        }
        let window = hwnd as usize; // a handle is a number any thread may use for these two calls
        let (mut session, mut power) = (false, false);
        Ok(move || {
            // SAFETY: plain registrations for a window of this process.
            unsafe {
                session = session || WTSRegisterSessionNotification(window as HWND, NOTIFY_FOR_THIS_SESSION) != 0;
                power = power || RegisterSuspendResumeNotification(window as HWND, DEVICE_NOTIFY_WINDOW_HANDLE) != 0;
            }
            session && power
        })
    }

    /// How long there has been no keyboard or mouse input in this Windows session. A reading Windows refuses is no idle time.
    pub fn idle_now() -> u64 {
        let mut last = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        // SAFETY: a struct of the size it names, and a clock.
        unsafe { if GetLastInputInfo(&mut last) == 0 { 0 } else { idle_between(last.dwTime, GetTickCount()) } }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::mpsc::channel;
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, SendMessageW, WS_OVERLAPPEDWINDOW};

        #[test]
        fn each_message_means_one_thing() {
            let cases = [
                (WM_SIZE, SIZE_MINIMIZED as usize, Some(Event::Minimised)),
                (WM_SIZE, SIZE_RESTORED as usize, Some(Event::Restored)),
                (WM_SIZE, SIZE_MAXIMIZED as usize, Some(Event::Restored)),
                (WM_SIZE, 3, None), // another window was restored
                (WM_ACTIVATE, 0, Some(Event::FocusLost)),
                (WM_ACTIVATE, 1, Some(Event::Focused)),
                (WM_ACTIVATE, 2, Some(Event::Focused)),
                (WM_ACTIVATE, 0x1_0001, None), // active, and minimised
                (WM_ACTIVATE, 0x1_0000, Some(Event::FocusLost)),
                (WM_WTSSESSION_CHANGE, 7, Some(Event::SessionLocked)),
                (WM_WTSSESSION_CHANGE, 8, Some(Event::SessionUnlocked)),
                (WM_WTSSESSION_CHANGE, 2, Some(Event::Disconnected)),
                (WM_WTSSESSION_CHANGE, 4, Some(Event::Disconnected)),
                (WM_WTSSESSION_CHANGE, 1, Some(Event::Connected)),
                (WM_WTSSESSION_CHANGE, 3, Some(Event::Connected)),
                (WM_WTSSESSION_CHANGE, 5, None), // a logon elsewhere
                (WM_POWERBROADCAST, 4, Some(Event::Suspended)),
                (WM_POWERBROADCAST, 7, Some(Event::Resumed)),
                (WM_POWERBROADCAST, 18, Some(Event::Resumed)),
                (WM_POWERBROADCAST, 10, None), // the charger went in or out
                (WM_QUERYENDSESSION, 0, Some(Event::Ending)),
                (WM_ENDSESSION, 1, Some(Event::Ending)),
                (WM_ENDSESSION, 0, Some(Event::NotEnding)),
                (0x0200, 0, None), // the mouse moved
            ];
            for (msg, wparam, want) in cases {
                assert_eq!(event_of(msg, wparam), want, "{msg:#x} {wparam:#x}");
            }
        }

        #[test]
        fn a_real_window_is_heard_until_it_is_gone() {
            let name: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let null = std::ptr::null_mut();
            // SAFETY: a plain window of a class Windows itself has, never shown, on this test's own thread.
            let hwnd = unsafe { CreateWindowExW(0, name.as_ptr(), name.as_ptr(), WS_OVERLAPPEDWINDOW, 0, 0, 200, 200, null, null, null, std::ptr::null()) };
            assert!(!hwnd.is_null());
            let (tx, rx) = channel();
            let mut registered = listen(hwnd, tx).expect("the hook");
            assert!(registered(), "Windows tells this window of locking and sleep");
            assert!(registered(), "asked again, it stays registered");
            while rx.try_recv().is_ok() {}
            for (msg, wparam) in [(WM_SIZE, SIZE_MINIMIZED as usize), (WM_WTSSESSION_CHANGE, 7), (WM_POWERBROADCAST, 4)] {
                // SAFETY: messages to our own window.
                unsafe { SendMessageW(hwnd, msg, wparam, 0) };
            }
            assert_eq!(rx.try_iter().collect::<Vec<_>>(), [Event::Minimised, Event::SessionLocked, Event::Suspended]);
            // SAFETY: our own window, on its own thread.
            assert_ne!(unsafe { SendMessageW(hwnd, WM_QUERYENDSESSION, 0, 0) }, 0, "Windows is never held up");
            assert_ne!(unsafe { DestroyWindow(hwnd) }, 0);
            let rest: Vec<_> = rx.iter().collect(); // ends only once the hook let its sender go
            assert_eq!(rest.first(), Some(&Event::Ending));
        }

        #[test]
        fn the_idle_time_can_be_read() {
            assert!(idle_now() < u64::from(u32::MAX));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Act::*;
    use super::Event::*;
    use super::*;
    use std::sync::mpsc::channel;

    /// Feeds events in, all with fresh input, a second apart from `from`.
    fn acts(watch: &mut Watch, from: u64, events: &[Event]) -> Vec<Vec<Act>> {
        events.iter().enumerate().map(|(i, e)| watch.on(*e, 0, from + i as u64 * 1000)).collect()
    }

    #[test]
    fn what_locks_and_what_does_not() {
        for event in [Minimised, SessionLocked, Disconnected, Suspended, Ending, Closing] {
            assert!(should_lock(event, 0), "{event:?}");
        }
        for event in [FocusLost, Focused, Restored, SessionUnlocked, Connected, Resumed, NotEnding, LockDone, PageStarted, Tick] {
            assert!(!should_lock(event, 0), "{event:?}");
        }
        assert!(!should_lock(Tick, 299_000));
        assert!(!should_lock(Tick, 299_999));
        assert!(should_lock(Tick, 300_000));
        assert!(should_lock(FocusLost, 300_000));
    }

    #[test]
    fn each_way_of_leaving_tells_the_page_once_and_its_end_tells_it_once() {
        for (away, back) in [(Minimised, Restored), (SessionLocked, SessionUnlocked), (Disconnected, Connected), (Suspended, Resumed), (Ending, NotEnding)] {
            let mut w = Watch::default();
            assert_eq!(acts(&mut w, 0, &[away, away, LockDone, back, back]), [vec![TellLeave], vec![], vec![Forget], vec![TellResume], vec![]], "{away:?}");
        }
    }

    #[test]
    fn another_window_in_front_is_no_leave() {
        let mut w = Watch::default();
        assert_eq!(acts(&mut w, 0, &[FocusLost, Focused, FocusLost]), [vec![], vec![], vec![]]);
    }

    #[test]
    fn the_person_is_back_only_when_every_reason_is_over() {
        let mut w = Watch::default();
        let said = acts(&mut w, 0, &[Minimised, SessionLocked, LockDone, Restored, Suspended, SessionUnlocked, Resumed]);
        assert_eq!(said, [vec![TellLeave], vec![], vec![Forget], vec![], vec![], vec![], vec![TellResume]]);
    }

    #[test]
    fn five_minutes_without_input_locks_and_the_first_input_brings_the_lock_screen() {
        let mut w = Watch::default();
        assert_eq!(w.on(Tick, 299_999, 0), []);
        assert_eq!(w.on(Tick, 300_000, 1), [TellLeave]);
        assert_eq!(w.on(LockDone, 300_100, 100), [Forget]);
        assert_eq!(w.on(Tick, 300_600, 600), []);
        assert_eq!(w.on(Tick, 20, 1100), [TellResume]);
        // away for another reason meanwhile: input alone brings nothing back
        assert_eq!(w.on(Tick, 300_000, 2000), [TellLeave]);
        assert_eq!(w.on(SessionLocked, 300_500, 2500), []);
        assert_eq!(w.on(LockDone, 300_500, 2600), [Forget]);
        assert_eq!(w.on(Tick, 10, 3000), []);
        assert_eq!(w.on(SessionUnlocked, 10, 3500), [TellResume]);
    }

    #[test]
    fn the_window_in_front_again_ends_all_but_idling_and_being_minimised() {
        let mut w = Watch::default();
        // the messages of the end went missing
        assert_eq!(acts(&mut w, 0, &[SessionLocked, Disconnected, Suspended, Ending, LockDone, Focused]).last(), Some(&vec![TellResume]));
        let mut w = Watch::default();
        assert_eq!(acts(&mut w, 0, &[Minimised, LockDone, Focused]).last(), Some(&vec![]));
        let mut w = Watch::default();
        w.on(Tick, IDLE_LIMIT_MS, 0);
        assert_eq!(w.on(Focused, IDLE_LIMIT_MS, 1), []);
    }

    #[test]
    fn a_page_that_does_not_answer_is_loaded_anew_and_then_the_app_ends() {
        let mut w = Watch::default();
        assert_eq!(w.on(Minimised, 0, 1000), [TellLeave]);
        assert_eq!(w.on(Tick, 0, 1000 + LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 1000 + LEAVE_CAP_MS), [Reload]);
        // the new page comes up locked, and nothing more is asked of it
        assert_eq!(w.on(PageStarted, 0, 1500 + LEAVE_CAP_MS), []);
        assert_eq!(w.on(Tick, 0, 9 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Restored, 0, 9 * LEAVE_CAP_MS), [TellResume]);
        // no new page came either
        let mut w = Watch::default();
        w.on(SessionLocked, 0, 0);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS), [Reload]);
        assert_eq!(w.on(Tick, 0, 2 * LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 2 * LEAVE_CAP_MS), [Exit]);
    }

    #[test]
    fn coming_back_does_not_let_a_silent_page_off() {
        let mut w = Watch::default();
        assert_eq!(w.on(Minimised, 0, 0), [TellLeave]);
        assert_eq!(w.on(Restored, 0, 1000), [TellResume]);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS), [Reload]);
    }

    #[test]
    fn a_page_asleep_with_the_pc_gets_its_time_again() {
        let mut w = Watch::default();
        assert_eq!(w.on(Suspended, 0, 0), [TellLeave]);
        assert_eq!(w.on(Tick, 0, 50 * LEAVE_CAP_MS), [], "the clock ran on through the night");
        assert_eq!(w.on(SessionLocked, 0, 50 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Resumed, 0, 50 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Tick, 0, 51 * LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 51 * LEAVE_CAP_MS), [Reload]);
    }

    #[test]
    fn a_closed_window_ends_the_app_once_the_page_has_locked_or_its_time_is_up() {
        let mut w = Watch::default();
        assert_eq!(acts(&mut w, 0, &[Closing, FocusLost, Closing, Restored, Focused, LockDone]), [vec![TellLeave], vec![], vec![], vec![], vec![], vec![Forget, Exit]]);
        let mut w = Watch::default();
        assert_eq!(w.on(Closing, 0, 0), [TellLeave]);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS), [Exit]);
        // closed from the taskbar while minimised: asked again, since the first answer may still be on its way
        let mut w = Watch::default();
        assert_eq!(acts(&mut w, 0, &[Minimised, LockDone, Closing, LockDone]), [vec![TellLeave], vec![Forget], vec![TellLeave], vec![Forget, Exit]]);
        // a reload while closing: the new page has nothing open
        let mut w = Watch::default();
        assert_eq!(acts(&mut w, 0, &[Closing, PageStarted]), [vec![TellLeave], vec![Exit]]);
    }

    #[test]
    fn the_watch_looks_again_in_time_for_whatever_comes_next() {
        let mut w = Watch::default();
        assert_eq!(w.wait_ms(0, 0), LONGEST_WAIT_MS);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS - 2000, 0), 2000);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 0), 1, "never a wait of nothing, which would spin");
        w.on(Tick, IDLE_LIMIT_MS, 0);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 0), IDLE_LOOK_MS);
        w.on(LockDone, IDLE_LIMIT_MS, 100);
        w.on(SessionLocked, IDLE_LIMIT_MS, 200);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 200), LONGEST_WAIT_MS, "a locked PC is not looked at twice a second all night");
        let mut w = Watch::default();
        w.on(Minimised, 0, 0);
        assert_eq!(w.wait_ms(0, 4000), LEAVE_CAP_MS - 4000, "the page's answer is due sooner");
        let mut w = Watch::default();
        w.on(Suspended, 0, 0);
        assert_eq!(w.wait_ms(0, LEAVE_CAP_MS * 3), LONGEST_WAIT_MS);
    }

    #[test]
    fn idle_time_survives_the_clock_starting_over() {
        assert_eq!(idle_between(1000, 301_000), 300_000);
        assert_eq!(idle_between(u32::MAX - 999, 2000), 3000);
        assert_eq!(idle_between(5000, 4990), 0, "input that came between the two readings");
        assert_eq!(idle_between(7, 7), 0);
    }

    #[test]
    fn the_thread_does_what_the_watch_says_and_ends_with_its_events() {
        let (tx, rx) = channel();
        for event in [Minimised, LockDone, Restored, Closing, LockDone] {
            tx.send(event).unwrap();
        }
        drop(tx);
        let (mut done, mut looks) = (Vec::new(), 0);
        run(&rx, || 0, || looks += 1, |a| done.push(a));
        assert_eq!(done, [TellLeave, Forget, TellResume, TellLeave, Forget, Exit]);
        assert_eq!(looks, 6);
    }
}
