//! When the PC app locks (design §9.5; D-45): its window minimised or closed, Windows locked, asleep, signed out or
//! switched to another user, and five minutes without the keyboard or mouse. Never merely another window in front.
//!
//! The page does the locking (`src/device/desktop/lock.ts`): it is told with an event, saves what was typed, locks and
//! answers with `lock_done`. The shell keeps the last word: a page that doesn't answer in time is loaded anew, which
//! leaves nothing open, and a page that can't even be loaded anew ends with the app. A window being closed is hidden at
//! once and the app ends when the page has answered, or when its time is up. Nothing is expected of a page that is still
//! loading: it says when it listens (`lock_ready`), and it has nothing open before that.
//!
//! When Windows ends the session, or an installer closes the app, the app is gone the moment its windows have answered
//! the last message. So that answer waits, for a few seconds at most, until the page has saved and locked.
//!
//! `Watch` is the whole decision, with no Windows in it. `hook` turns the window's messages into events, and one thread
//! runs the watch.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

/// Without input for this long, the app locks.
pub const IDLE_LIMIT_MS: u64 = 5 * 60 * 1000;
/// How long the page has to lock: its own cap on the snapshot is 3 s (`SNAPSHOT_CAP_MS`), and a sync push shares it.
pub const LEAVE_CAP_MS: u64 = 10_000;
/// A window closed while its page still loads: nothing can be open yet, so the page gets only this long to say it listens.
pub const LOADING_CAP_MS: u64 = 2_000;
/// Windows ending the session waits this long for the page, and no longer: at 5 s it calls an app hung.
pub const END_CAP_MS: u64 = 4_000;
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
    /// the page listens: from now on it must answer
    Ready,
    /// the page's own process went, and all it held with it
    PageDied,
    /// the web engine went, and every page with it
    EngineDied,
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
    /// the page didn't answer, or is gone: load it anew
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
    /// the page on screen has said that it listens
    ready: bool,
}

impl Watch {
    /// Whether nothing of the record is open, as far as the page has said: the app may end now and lose nothing.
    pub fn shut(&self) -> bool {
        !self.ready || (self.told && self.answer_by.is_none())
    }

    /// Whether the end of the session, which the watch has heard of, may go on.
    pub fn may_end(&self) -> bool {
        self.ending && self.shut()
    }

    /// Away for a reason that ends with an event of its own.
    fn away(&self) -> bool {
        self.minimised || self.session_locked || self.disconnected || self.asleep || self.ending
    }

    pub fn on(&mut self, event: Event, idle_ms: u64, now_ms: u64) -> Vec<Act> {
        let mut acts = Vec::new();
        let slept = self.asleep;
        let was_away = self.away();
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
                self.ready = event == Event::LockDone;
                if event == Event::LockDone {
                    acts.push(Act::Forget);
                }
                if self.closing {
                    acts.push(Act::Exit);
                }
                return acts;
            }
            Event::Ready => {
                self.ready = true;
                if self.told {
                    // the app was left while the page loaded: now it can hear it, and its time begins
                    self.answer_by = Some(now_ms + LEAVE_CAP_MS);
                    acts.push(Act::TellLeave);
                }
                return acts;
            }
            Event::PageDied => {
                // one that goes before it ever listened would go again
                let once_more = self.ready && !self.closing;
                self.ready = false;
                self.reloading = true;
                self.answer_by = Some(now_ms + LEAVE_CAP_MS);
                return vec![Act::Forget, if once_more { Act::Reload } else { Act::Exit }];
            }
            Event::EngineDied => return vec![Act::Forget, Act::Exit],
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
            self.answer_by = Some(now_ms + if self.ready { LEAVE_CAP_MS } else { LOADING_CAP_MS });
            acts.push(Act::TellLeave);
        } else if should_lock(event, idle_ms) && (!self.told || (self.away() && !was_away && self.answer_by.is_none())) {
            // left for real after a mere want of input: the window was in front all along, and whether something was
            // opened in it since then is the page's to say, not the input clock's. So it is told once more.
            self.told = true;
            if self.ready {
                self.answer_by = Some(now_ms + LEAVE_CAP_MS);
            }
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

/// The end of the session, between the window's thread, which holds it, and the watch, which knows when it may go on.
#[derive(Default)]
pub struct End {
    /// `Watch::may_end`, as of the last event
    shut: AtomicBool,
    since: OnceLock<Instant>,
    /// what is still to be done on the window's thread before the app goes with the session
    last: OnceLock<Box<dyn Fn() + Send + Sync>>,
}

impl End {
    /// Whether the end may go on: the page has locked, or its time is up. The time is one for all the app's windows.
    pub fn may_go_on(&self) -> bool {
        self.shut.load(Ordering::SeqCst) || self.since.get_or_init(Instant::now).elapsed() >= Duration::from_millis(END_CAP_MS)
    }

    /// Sets what is done last, whether or not the page has locked in time. Only the first one counts.
    pub fn do_last(&self, last: impl Fn() + Send + Sync + 'static) {
        let _ = self.last.set(Box::new(last));
    }

    fn done_last(&self) {
        if let Some(last) = self.last.get() {
            last();
        }
    }
}

/// Runs the watch until its events end. `idle_ms` reads how long there has been no input; `each_time` runs at every look.
pub fn run(events: &Receiver<Event>, end: &End, idle_ms: impl Fn() -> u64, mut each_time: impl FnMut(), mut act: impl FnMut(Act)) {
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
        end.shut.store(watch.may_end(), Ordering::SeqCst);
    }
}

/// How long there has been no input, from two readings of Windows' 32-bit clock, which starts over every 49.7 days. A
/// last input that seems to come after now (one that arrived between the two readings) is no idle time at all.
pub fn idle_between(last_input: u32, now: u32) -> u64 {
    let gone = now.wrapping_sub(last_input);
    if gone > u32::MAX / 2 { 0 } else { u64::from(gone) }
}

#[cfg(windows)]
pub use on_windows::{helper_window, idle_now, listen};

#[cfg(windows)]
mod on_windows {
    use super::{End, Event, Sender, idle_between};
    use std::sync::Arc;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::Power::RegisterSuspendResumeNotification;
    use windows_sys::Win32::System::RemoteDesktop::{NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification};
    use windows_sys::Win32::System::Shutdown::{ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy};
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DEVICE_NOTIFY_WINDOW_HANDLE, DispatchMessageW, EnumThreadWindows, GetClassNameW, MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx,
        PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMECRITICAL, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND, PM_REMOVE, PeekMessageW, PostQuitMessage, QS_ALLINPUT,
        SIZE_MAXIMIZED, SIZE_MINIMIZED, SIZE_RESTORED, TranslateMessage, WM_ACTIVATE, WM_ENDSESSION, WM_NCDESTROY, WM_POWERBROADCAST, WM_QUERYENDSESSION,
        WM_QUIT, WM_SIZE, WM_WTSSESSION_CHANGE, WTS_CONSOLE_CONNECT, WTS_CONSOLE_DISCONNECT, WTS_REMOTE_CONNECT, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK,
        WTS_SESSION_UNLOCK,
    };

    /// This hook's own number among the window's subclasses, and its number on the framework's helper window.
    const HOOK_ID: usize = 0x4443_4C57;
    const HELPER_HOOK_ID: usize = 0x4443_4C58;
    /// The framework's window that nobody sees: told that the session ends, it ends the process on the spot.
    const HELPER_CLASS: &str = "Tao Thread Event Target";

    /// What a hooked window keeps at hand.
    struct Hooked {
        events: Sender<Event>,
        end: Arc<End>,
    }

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

    /// Holds the end of the session until the page has locked or its time is up. The page's answer comes to this same
    /// thread, so its messages go on running meanwhile.
    fn hold_the_end(hwnd: HWND, end: &End) {
        let why: Vec<u16> = "Saving what you wrote\0".encode_utf16().collect();
        // SAFETY: this thread's own window and messages; `why` outlives the call, and `msg` is a plain struct Windows fills.
        unsafe {
            ShutdownBlockReasonCreate(hwnd, why.as_ptr());
            'held: while !end.may_go_on() {
                MsgWaitForMultipleObjectsEx(0, std::ptr::null(), 20, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
                let mut msg: MSG = std::mem::zeroed();
                while !end.may_go_on() && PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    if msg.message == WM_QUIT {
                        PostQuitMessage(msg.wParam as i32); // the loop below this one is to end: it hears it again
                        break 'held;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            ShutdownBlockReasonDestroy(hwnd);
        }
        end.done_last();
    }

    /// Hears the window's messages before the window does, passes on what the watch needs, and changes none of them. The
    /// last one of a session is let through once the page has locked. The helper window is heard for the end alone.
    unsafe extern "system" fn hook(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, id: usize, data: usize) -> LRESULT {
        let hooked = data as *mut Hooked;
        if let Some(event) = event_of(msg, wparam).filter(|e| id == HOOK_ID || matches!(e, Event::Ending | Event::NotEnding)) {
            // SAFETY: `data` is the box `listen` gave this hook, freed only below, with the hook itself.
            let _ = unsafe { &*hooked }.events.send(event);
        }
        if msg == WM_ENDSESSION && wparam != 0 {
            // SAFETY: as above; a share of its own, since the window could go while its messages run
            let end = unsafe { &*hooked }.end.clone();
            hold_the_end(hwnd, &end);
        }
        if msg == WM_NCDESTROY {
            // SAFETY: the window's last message, on its own thread: the hook goes, and then what it was given.
            unsafe {
                RemoveWindowSubclass(hwnd, Some(hook), id);
                drop(Box::from_raw(hooked));
            }
        }
        // SAFETY: the message goes on as it came.
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    /// The framework's helper window, among this thread's own.
    pub fn helper_window() -> Option<*mut core::ffi::c_void> {
        unsafe extern "system" fn look(hwnd: HWND, found: LPARAM) -> i32 {
            let mut name = [0u16; 64];
            // SAFETY: a buffer of the length it is given with, and `found` is the caller's own variable below.
            unsafe {
                let len = GetClassNameW(hwnd, name.as_mut_ptr(), name.len() as i32).max(0) as usize;
                if String::from_utf16_lossy(&name[..len]) != HELPER_CLASS {
                    return 1;
                }
                *(found as *mut HWND) = hwnd;
            }
            0
        }
        let mut found: HWND = std::ptr::null_mut();
        // SAFETY: this thread's own windows; `found` outlives the call.
        unsafe { EnumThreadWindows(GetCurrentThreadId(), Some(look), &raw mut found as LPARAM) };
        (!found.is_null()).then_some(found)
    }

    fn hook_onto(hwnd: HWND, id: usize, events: Sender<Event>, end: Arc<End>) -> Result<(), &'static str> {
        let hooked = Box::into_raw(Box::new(Hooked { events, end }));
        // SAFETY: called on the window's thread; the hook owns `hooked` from here on.
        if unsafe { SetWindowSubclass(hwnd, Some(hook), id, hooked as usize) } == 0 {
            // SAFETY: the hook was never set, so the box is still ours.
            drop(unsafe { Box::from_raw(hooked) });
            return Err("the window can't be listened to");
        }
        Ok(())
    }

    /// Starts listening to the window, and to the framework's helper (both on their own thread). Answers a check to run
    /// again and again until it says true: Windows can refuse to tell of locking while it is still starting up.
    pub fn listen(
        window: *mut core::ffi::c_void,
        helper: Option<*mut core::ffi::c_void>,
        events: Sender<Event>,
        end: Arc<End>,
    ) -> Result<impl FnMut() -> bool + Send + 'static, &'static str> {
        let hwnd: HWND = window;
        if let Some(helper) = helper {
            hook_onto(helper, HELPER_HOOK_ID, events.clone(), end.clone())?;
        }
        hook_onto(hwnd, HOOK_ID, events, end)?;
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
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::{Duration, Instant};
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, SendMessageW, WS_OVERLAPPEDWINDOW};

        /// A plain window of a class Windows itself has, never shown, on this test's own thread.
        fn a_window() -> HWND {
            let name: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let null = std::ptr::null_mut();
            // SAFETY: names that outlive the call, and no parent, menu or instance.
            let hwnd = unsafe { CreateWindowExW(0, name.as_ptr(), name.as_ptr(), WS_OVERLAPPEDWINDOW, 0, 0, 200, 200, null, null, null, std::ptr::null()) };
            assert!(!hwnd.is_null());
            hwnd
        }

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
            let hwnd = a_window();
            let (tx, rx) = channel();
            let mut registered = listen(hwnd, None, tx, Arc::default()).expect("the hook");
            assert!(registered(), "Windows tells this window of locking and sleep");
            assert!(registered(), "asked again, it stays registered");
            while rx.try_recv().is_ok() {}
            for (msg, wparam) in [(WM_SIZE, SIZE_MINIMIZED as usize), (WM_WTSSESSION_CHANGE, 7), (WM_POWERBROADCAST, 4)] {
                // SAFETY: messages to our own window.
                unsafe { SendMessageW(hwnd, msg, wparam, 0) };
            }
            assert_eq!(rx.try_iter().collect::<Vec<_>>(), [Event::Minimised, Event::SessionLocked, Event::Suspended]);
            // SAFETY: our own window, on its own thread.
            assert_ne!(unsafe { SendMessageW(hwnd, WM_QUERYENDSESSION, 0, 0) }, 0, "the question itself is never held up");
            assert_ne!(unsafe { DestroyWindow(hwnd) }, 0);
            let rest: Vec<_> = rx.iter().collect(); // ends only once the hook let its sender go
            assert_eq!(rest.first(), Some(&Event::Ending));
        }

        #[test]
        fn the_helper_window_is_heard_for_the_end_alone() {
            let (hwnd, helper, (tx, rx)) = (a_window(), a_window(), channel());
            let end: Arc<End> = Arc::default();
            end.shut.store(true, Ordering::SeqCst);
            let _registered = listen(hwnd, Some(helper), tx, end).expect("the hooks");
            for (msg, wparam) in [(WM_SIZE, SIZE_MINIMIZED as usize), (WM_POWERBROADCAST, 4), (WM_QUERYENDSESSION, 0), (WM_ENDSESSION, 0), (WM_ENDSESSION, 1)] {
                // SAFETY: messages to our own window.
                unsafe { SendMessageW(helper, msg, wparam, 0) };
            }
            assert_eq!(rx.try_iter().collect::<Vec<_>>(), [Event::Ending, Event::NotEnding, Event::Ending]);
            // SAFETY: our own windows, on their own thread.
            unsafe { (DestroyWindow(helper), DestroyWindow(hwnd)) };
            assert!(rx.recv().is_err(), "both hooks let their senders go");
        }

        /// How long the last message of a session is held, with a page that locks after `page`, if ever.
        fn held(page: Option<Duration>, to_helper: bool) -> Duration {
            let (hwnd, helper, (tx, rx)) = (a_window(), a_window(), channel());
            let end: Arc<End> = Arc::default();
            let _registered = listen(hwnd, Some(helper), tx, end.clone()).expect("the hooks");
            let (this, last) = (std::thread::current().id(), Arc::new(AtomicUsize::new(0)));
            let count = last.clone();
            end.do_last(move || {
                assert_eq!(std::thread::current().id(), this, "on the window's own thread");
                count.fetch_add(1, Ordering::SeqCst);
            });
            let page = page.map(|wait| {
                std::thread::spawn(move || {
                    std::thread::sleep(wait);
                    end.shut.store(true, Ordering::SeqCst);
                })
            });
            let since = Instant::now();
            // SAFETY: a message to our own window.
            unsafe { SendMessageW(if to_helper { helper } else { hwnd }, WM_ENDSESSION, 1, 0) };
            let took = since.elapsed();
            assert_eq!(rx.try_iter().next(), Some(Event::Ending));
            assert_eq!(last.load(Ordering::SeqCst), 1, "what is left to do is done before the end goes on, whether the page answered or not");
            if page.is_none() {
                let again = Instant::now();
                // SAFETY: as above.
                unsafe { SendMessageW(hwnd, WM_ENDSESSION, 1, 0) };
                assert!(again.elapsed() < Duration::from_millis(500), "the next window doesn't wait all over again");
            }
            page.map(|p| p.join());
            // SAFETY: our own windows, on their own thread.
            unsafe { (DestroyWindow(helper), DestroyWindow(hwnd)) };
            took
        }

        #[test]
        fn the_end_of_the_session_waits_for_the_page_and_no_longer_than_it_may() {
            let cap = Duration::from_millis(super::super::END_CAP_MS);
            // more than the page's own 3 s for its snapshot, less than the 5 s after which Windows calls an app hung
            assert!(cap > Duration::from_secs(3) && cap < Duration::from_secs(5), "{cap:?}");
            for to_helper in [false, true] {
                let took = held(Some(Duration::from_millis(300)), to_helper);
                assert!(took >= Duration::from_millis(290) && took < cap, "{took:?}, helper {to_helper}");
            }
            assert!(held(Some(Duration::ZERO), false) < Duration::from_millis(1000));
            let took = held(None, true);
            assert!(took >= cap && took < cap + Duration::from_millis(900), "{took:?}");
        }

        #[test]
        fn while_the_end_is_held_the_threads_messages_run() {
            use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_APP};
            // a second hooked window stands for the page: its message, posted during the hold, is what ends the hold
            unsafe extern "system" fn page(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM, _id: usize, end: usize) -> LRESULT {
                if msg == WM_APP {
                    // SAFETY: the test's own `End`, alive until its windows are gone.
                    unsafe { &*(end as *const End) }.shut.store(true, Ordering::SeqCst);
                }
                // SAFETY: the message goes on as it came.
                unsafe { DefSubclassProc(hwnd, msg, w, l) }
            }
            let (hwnd, other, (tx, _rx)) = (a_window(), a_window(), channel());
            let end: Arc<End> = Arc::default();
            let _registered = listen(hwnd, None, tx, end.clone()).expect("the hook");
            // SAFETY: our own windows; `end` outlives them.
            unsafe { SetWindowSubclass(other, Some(page), 1, Arc::as_ptr(&end) as usize) };
            let to = other as usize;
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                // SAFETY: a message posted to a window of this process.
                unsafe { PostMessageW(to as HWND, WM_APP, 0, 0) };
            });
            let since = Instant::now();
            // SAFETY: a message to our own window.
            unsafe { SendMessageW(hwnd, WM_ENDSESSION, 1, 0) };
            let took = since.elapsed();
            assert!(took >= Duration::from_millis(190) && took < Duration::from_millis(2000), "{took:?}");
            // SAFETY: our own windows, on their own thread.
            unsafe { (DestroyWindow(other), DestroyWindow(hwnd)) };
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

    /// A watch whose page has loaded and listens.
    fn listening() -> Watch {
        let mut w = Watch::default();
        assert_eq!(w.on(PageStarted, 0, 0), []);
        assert_eq!(w.on(Ready, 0, 0), []);
        w
    }

    /// Feeds events in, all with fresh input, a second apart from `from`.
    fn acts(watch: &mut Watch, from: u64, events: &[Event]) -> Vec<Vec<Act>> {
        events.iter().enumerate().map(|(i, e)| watch.on(*e, 0, from + i as u64 * 1000)).collect()
    }

    #[test]
    fn what_locks_and_what_does_not() {
        for event in [Minimised, SessionLocked, Disconnected, Suspended, Ending, Closing] {
            assert!(should_lock(event, 0), "{event:?}");
        }
        for event in [FocusLost, Focused, Restored, SessionUnlocked, Connected, Resumed, NotEnding, LockDone, PageStarted, Ready, PageDied, EngineDied, Tick] {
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
            let mut w = listening();
            assert_eq!(acts(&mut w, 0, &[away, away, LockDone, back, back]), [vec![TellLeave], vec![], vec![Forget], vec![TellResume], vec![]], "{away:?}");
        }
    }

    #[test]
    fn another_window_in_front_is_no_leave() {
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[FocusLost, Focused, FocusLost]), [vec![], vec![], vec![]]);
    }

    #[test]
    fn the_person_is_back_only_when_every_reason_is_over() {
        let mut w = listening();
        let said = acts(&mut w, 0, &[Minimised, SessionLocked, LockDone, Restored, Suspended, SessionUnlocked, Resumed]);
        assert_eq!(said, [vec![TellLeave], vec![], vec![Forget], vec![], vec![], vec![], vec![TellResume]]);
    }

    #[test]
    fn five_minutes_without_input_locks_and_the_first_input_brings_the_lock_screen() {
        let mut w = listening();
        assert_eq!(w.on(Tick, 299_999, 0), []);
        assert_eq!(w.on(Tick, 300_000, 1), [TellLeave]);
        assert_eq!(w.on(LockDone, 300_100, 100), [Forget]);
        assert_eq!(w.on(Tick, 300_600, 600), []);
        assert_eq!(w.on(Tick, 20, 1100), [TellResume]);
        // away for another reason before the page has answered: input alone brings nothing back
        assert_eq!(w.on(Tick, 300_000, 2000), [TellLeave]);
        assert_eq!(w.on(SessionLocked, 300_500, 2500), []);
        assert_eq!(w.on(LockDone, 300_500, 2600), [Forget]);
        assert_eq!(w.on(Tick, 10, 3000), []);
        assert_eq!(w.on(SessionUnlocked, 10, 3500), [TellResume]);
    }

    #[test]
    fn a_page_that_locked_for_want_of_input_is_told_again_when_the_app_is_really_left() {
        for away in [Minimised, SessionLocked, Disconnected, Suspended, Ending] {
            let mut w = listening();
            assert_eq!(w.on(Tick, IDLE_LIMIT_MS, 0), [TellLeave]);
            assert_eq!(w.on(LockDone, IDLE_LIMIT_MS, 100), [Forget]);
            // whatever the input clock says, something may be open in it by now
            assert_eq!(w.on(away, IDLE_LIMIT_MS + 5000, 5000), [TellLeave], "{away:?}");
            assert!(!w.shut(), "{away:?}: only its answer says that nothing is");
            assert_eq!(w.on(away, IDLE_LIMIT_MS + 5100, 5100), [], "{away:?}: once");
            assert_eq!(w.on(LockDone, IDLE_LIMIT_MS + 5200, 5200), [Forget]);
            assert!(w.shut());
            // left for a second reason while away: nobody could have opened it
            assert_eq!(w.on(if away == Minimised { SessionLocked } else { Minimised }, IDLE_LIMIT_MS + 6000, 6000), []);
            assert!(w.shut());
        }
        // and one that doesn't answer is loaded anew, as ever
        let mut w = listening();
        w.on(Tick, IDLE_LIMIT_MS, 0);
        w.on(LockDone, IDLE_LIMIT_MS, 100);
        w.on(Minimised, IDLE_LIMIT_MS, 5000);
        assert_eq!(w.on(Tick, IDLE_LIMIT_MS, 5000 + LEAVE_CAP_MS), [Reload]);
    }

    #[test]
    fn the_end_waits_until_the_watch_has_heard_of_it() {
        let mut w = listening();
        w.on(Tick, IDLE_LIMIT_MS, 0);
        w.on(LockDone, IDLE_LIMIT_MS, 100);
        assert!(w.shut() && !w.may_end(), "locked as far as is known, and the end's own answer is still to come");
        w.on(Ending, IDLE_LIMIT_MS, 200);
        assert!(!w.may_end());
        w.on(LockDone, IDLE_LIMIT_MS, 300);
        assert!(w.may_end());
        w.on(NotEnding, IDLE_LIMIT_MS, 400);
        assert!(!w.may_end());
        // a page that still loads holds nothing up
        let mut w = Watch::default();
        w.on(Ending, 0, 0);
        assert!(w.may_end());
    }

    #[test]
    fn the_window_in_front_again_ends_all_but_idling_and_being_minimised() {
        let mut w = listening();
        // the messages of the end went missing
        assert_eq!(acts(&mut w, 0, &[SessionLocked, Disconnected, Suspended, Ending, LockDone, Focused]).last(), Some(&vec![TellResume]));
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[Minimised, LockDone, Focused]).last(), Some(&vec![]));
        let mut w = listening();
        w.on(Tick, IDLE_LIMIT_MS, 0);
        assert_eq!(w.on(Focused, IDLE_LIMIT_MS, 1), []);
    }

    #[test]
    fn a_page_that_does_not_answer_is_loaded_anew_and_then_the_app_ends() {
        let mut w = listening();
        assert_eq!(w.on(Minimised, 0, 1000), [TellLeave]);
        assert_eq!(w.on(Tick, 0, 1000 + LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 1000 + LEAVE_CAP_MS), [Reload]);
        // the new page comes up locked, and nothing is asked of it before it listens
        assert_eq!(w.on(PageStarted, 0, 1500 + LEAVE_CAP_MS), []);
        assert_eq!(w.on(Tick, 0, 9 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Restored, 0, 9 * LEAVE_CAP_MS), [TellResume]);
        // no new page came either
        let mut w = listening();
        w.on(SessionLocked, 0, 0);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS), [Reload]);
        assert_eq!(w.on(Tick, 0, 2 * LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 2 * LEAVE_CAP_MS), [Exit]);
    }

    #[test]
    fn coming_back_does_not_let_a_silent_page_off() {
        let mut w = listening();
        assert_eq!(w.on(Minimised, 0, 0), [TellLeave]);
        assert_eq!(w.on(Restored, 0, 1000), [TellResume]);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS), [Reload]);
    }

    #[test]
    fn a_page_asleep_with_the_pc_gets_its_time_again() {
        let mut w = listening();
        assert_eq!(w.on(Suspended, 0, 0), [TellLeave]);
        assert_eq!(w.on(Tick, 0, 50 * LEAVE_CAP_MS), [], "the clock ran on through the night");
        assert_eq!(w.on(SessionLocked, 0, 50 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Resumed, 0, 50 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Tick, 0, 51 * LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 51 * LEAVE_CAP_MS), [Reload]);
    }

    #[test]
    fn a_closed_window_ends_the_app_once_the_page_has_locked_or_its_time_is_up() {
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[Closing, FocusLost, Closing, Restored, Focused, LockDone]), [vec![TellLeave], vec![], vec![], vec![], vec![], vec![Forget, Exit]]);
        let mut w = listening();
        assert_eq!(w.on(Closing, 0, 0), [TellLeave]);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, LEAVE_CAP_MS), [Exit]);
        // closed from the taskbar while minimised: asked again, since the first answer may still be on its way
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[Minimised, LockDone, Closing, LockDone]), [vec![TellLeave], vec![Forget], vec![TellLeave], vec![Forget, Exit]]);
        // a reload while closing: the new page has nothing open
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[Closing, PageStarted]), [vec![TellLeave], vec![Exit]]);
    }

    #[test]
    fn a_page_still_loading_is_never_waited_for() {
        // minimised while it loads, and back before it listens: nothing is due, so nothing is loaded anew later
        let mut w = Watch::default();
        assert_eq!(w.on(PageStarted, 0, 0), []);
        assert_eq!(w.on(Minimised, 0, 150), [TellLeave], "said all the same, should it listen after all");
        assert_eq!(w.on(Restored, 0, 900), [TellResume]);
        assert_eq!(w.on(Ready, 0, 1200), []);
        assert_eq!(w.on(Tick, 0, 5 * LEAVE_CAP_MS), []);
        // still away when it listens: told then, and its time begins then
        let mut w = Watch::default();
        assert_eq!(w.on(Minimised, 0, 0), [TellLeave]);
        assert_eq!(w.on(Tick, 0, 3 * LEAVE_CAP_MS), []);
        assert_eq!(w.on(Ready, 0, 3 * LEAVE_CAP_MS), [TellLeave]);
        assert_eq!(w.on(Tick, 0, 4 * LEAVE_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, 4 * LEAVE_CAP_MS), [Reload]);
        // closed while it loads: a short wait only, or the page's own answer
        let mut w = Watch::default();
        assert_eq!(w.on(Closing, 0, 0), [TellLeave]);
        assert_eq!(w.on(Tick, 0, LOADING_CAP_MS - 1), []);
        assert_eq!(w.on(Tick, 0, LOADING_CAP_MS), [Exit]);
        let mut w = Watch::default();
        assert_eq!(w.on(Closing, 0, 0), [TellLeave]);
        assert_eq!(w.on(Ready, 0, 1000), [TellLeave]);
        assert_eq!(w.on(Tick, 0, LOADING_CAP_MS), [], "it listens: its whole time is its own");
        assert_eq!(w.on(LockDone, 0, 2100), [Forget, Exit]);
        // one that answers without ever having said so does listen
        let mut w = Watch::default();
        assert_eq!(acts(&mut w, 0, &[Minimised, LockDone, Restored, Minimised]), [vec![TellLeave], vec![Forget], vec![TellResume], vec![TellLeave]]);
        assert_eq!(w.on(Tick, 0, 2 * LEAVE_CAP_MS), [Reload]);
    }

    #[test]
    fn a_page_whose_process_goes_is_loaded_anew_and_one_that_goes_again_ends_the_app() {
        let mut w = listening();
        assert_eq!(w.on(PageDied, 0, 1000), [Forget, Reload]);
        assert_eq!(acts(&mut w, 2000, &[PageStarted, Ready, Tick]), [vec![], vec![], vec![]]);
        // no new page came
        let mut w = listening();
        assert_eq!(w.on(PageDied, 0, 1000), [Forget, Reload]);
        assert_eq!(w.on(Tick, 0, 1000 + LEAVE_CAP_MS), [Exit]);
        // it goes before it listens, or on the way out
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[PageDied, PageStarted, PageDied]), [vec![Forget, Reload], vec![], vec![Forget, Exit]]);
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[Closing, PageDied]), [vec![TellLeave], vec![Forget, Exit]]);
        // gone while the app was left: the new page is told so
        let mut w = listening();
        assert_eq!(acts(&mut w, 0, &[Minimised, PageDied, PageStarted, Ready, LockDone, Restored]), [vec![TellLeave], vec![Forget, Reload], vec![], vec![TellLeave], vec![Forget], vec![TellResume]]);
        let mut w = listening();
        assert_eq!(w.on(EngineDied, 0, 0), [Forget, Exit]);
    }

    #[test]
    fn the_app_may_end_only_while_nothing_is_open() {
        let mut w = Watch::default();
        assert!(w.shut(), "no page yet");
        w.on(PageStarted, 0, 0);
        assert!(w.shut(), "a page that loads has nothing open");
        w.on(Ready, 0, 0);
        assert!(!w.shut(), "from here on only the page knows");
        w.on(Ending, 0, 100);
        assert!(!w.shut(), "told, and still saving");
        w.on(LockDone, 0, 200);
        assert!(w.shut());
        w.on(NotEnding, 0, 300);
        assert!(!w.shut(), "the person is back, and may unlock");
        // locked already when the end comes
        let mut w = listening();
        acts(&mut w, 0, &[Minimised, LockDone, Ending]);
        assert!(w.shut());
        // a late answer to a leave that is over says nothing about now
        let mut w = listening();
        acts(&mut w, 0, &[Minimised, Restored, LockDone]);
        assert!(!w.shut());
    }

    #[test]
    fn the_watch_looks_again_in_time_for_whatever_comes_next() {
        let mut w = listening();
        assert_eq!(w.wait_ms(0, 0), LONGEST_WAIT_MS);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS - 2000, 0), 2000);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 0), 1, "never a wait of nothing, which would spin");
        w.on(Tick, IDLE_LIMIT_MS, 0);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 0), IDLE_LOOK_MS);
        w.on(LockDone, IDLE_LIMIT_MS, 100);
        w.on(SessionLocked, IDLE_LIMIT_MS, 200);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 200), LEAVE_CAP_MS, "told again, and its answer is due");
        w.on(LockDone, IDLE_LIMIT_MS, 200);
        assert_eq!(w.wait_ms(IDLE_LIMIT_MS, 200), LONGEST_WAIT_MS, "a locked PC is not looked at twice a second all night");
        let mut w = listening();
        w.on(Minimised, 0, 0);
        assert_eq!(w.wait_ms(0, 4000), LEAVE_CAP_MS - 4000, "the page's answer is due sooner");
        let mut w = listening();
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
        for event in [Ready, Minimised, LockDone, Restored, Ending, LockDone] {
            tx.send(event).unwrap();
        }
        drop(tx);
        let (mut done, mut looks, end) = (Vec::new(), 0, End::default());
        run(&rx, &end, || 0, || looks += 1, |a| done.push(a));
        assert_eq!(done, [TellLeave, Forget, TellResume, TellLeave, Forget]);
        assert_eq!(looks, 7);
        assert!(end.may_go_on(), "the last event left the page locked");

        // locked, and no end in sight: an end that comes now is held until it has been heard of
        let (tx, rx) = channel();
        for event in [Ready, Minimised, LockDone] {
            tx.send(event).unwrap();
        }
        drop(tx);
        let end = End::default();
        run(&rx, &end, || 0, || {}, |_| {});
        assert!(!end.may_go_on());
    }
}
