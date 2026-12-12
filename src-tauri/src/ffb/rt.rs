//! Real-time plumbing for the output loop: thread priority and timer
//! resolution, the high-resolution waitable timer, and the tick waits.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use hrtimer::HiResTimer;

/// The last slice of each output tick is a CPU spin rather than a sleep: no
/// Windows wait primitive returns exactly on a sub-millisecond deadline, and
/// the residual jitter is amplitude noise on a direct-drive wheel. The guard
/// bounds the cost (~5% of a core at 200 Hz, ~9% at 360 Hz).
const WAIT_SPIN_GUARD: Duration = Duration::from_micros(250);

// ── Windows real-time knobs (thread priority + 1 ms timer) via direct FFI, so we
// don't pull in the heavy `windows` crate. ──
#[cfg(windows)]
mod winrt {
    #[link(name = "winmm")]
    extern "system" {
        pub fn timeBeginPeriod(u: u32) -> u32;
        pub fn timeEndPeriod(u: u32) -> u32;
    }
    extern "system" {
        pub fn GetCurrentThread() -> isize;
        pub fn SetThreadPriority(h: isize, p: i32) -> i32;
    }
    pub const THREAD_PRIORITY_TIME_CRITICAL: i32 = 15;
    pub const THREAD_PRIORITY_NORMAL: i32 = 0;
}

/// High-resolution waitable timer (Windows 10 1803+), direct FFI for the same
/// reason as `winrt`. `Condvar::wait_timeout` is rounded to the system timer
/// (~1 ms with `timeBeginPeriod`), which is a third of an output tick at
/// 360 Hz; this wakes an order of magnitude closer to the deadline. The caller
/// still spins the last `WAIT_SPIN_GUARD` because even a high-resolution wake
/// carries scheduler latency.
#[cfg(windows)]
pub(super) mod hrtimer {
    use std::ffi::c_void;
    use std::time::Duration;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateWaitableTimerExW(
            attrs: *mut c_void,
            name: *const u16,
            flags: u32,
            access: u32,
        ) -> isize;
        fn SetWaitableTimer(
            timer: isize,
            due: *const i64,
            period_ms: i32,
            routine: *mut c_void,
            routine_arg: *mut c_void,
            resume: i32,
        ) -> i32;
        fn WaitForSingleObject(handle: isize, ms: u32) -> u32;
        fn CloseHandle(handle: isize) -> i32;
    }

    const CREATE_WAITABLE_TIMER_HIGH_RESOLUTION: u32 = 0x0000_0002;
    const TIMER_ALL_ACCESS: u32 = 0x001F_0003;
    const INFINITE: u32 = 0xFFFF_FFFF;

    pub struct HiResTimer(isize);

    impl HiResTimer {
        pub fn create() -> Option<HiResTimer> {
            let h = unsafe {
                CreateWaitableTimerExW(
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    TIMER_ALL_ACCESS,
                )
            };
            if h == 0 {
                None
            } else {
                Some(HiResTimer(h))
            }
        }

        /// Block for `d`. False when the timer call failed, so the caller can
        /// fall back to the condvar rather than losing the deadline entirely.
        pub fn wait(&self, d: Duration) -> bool {
            let micros = d.as_micros().min((i64::MAX / 10) as u128) as i64;
            let due = -micros * 10; // 100 ns units; negative = relative
            unsafe {
                if SetWaitableTimer(self.0, &due, 0, std::ptr::null_mut(), std::ptr::null_mut(), 0) == 0 {
                    return false;
                }
                WaitForSingleObject(self.0, INFINITE) == 0
            }
        }
    }

    impl Drop for HiResTimer {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
}

#[cfg(not(windows))]
pub(super) mod hrtimer {
    use std::time::Duration;

    pub struct HiResTimer;

    impl HiResTimer {
        pub fn create() -> Option<HiResTimer> {
            None
        }
        pub fn wait(&self, _d: Duration) -> bool {
            false
        }
    }
}

pub(super) fn realtime_begin() {
    #[cfg(windows)]
    unsafe {
        winrt::SetThreadPriority(winrt::GetCurrentThread(), winrt::THREAD_PRIORITY_TIME_CRITICAL);
        winrt::timeBeginPeriod(1);
    }
}
pub(super) fn realtime_end() {
    #[cfg(windows)]
    unsafe {
        winrt::SetThreadPriority(winrt::GetCurrentThread(), winrt::THREAD_PRIORITY_NORMAL);
        winrt::timeEndPeriod(1);
    }
}

/// Wait for the next output tick with a wheel open: the high-resolution timer
/// (the condvar where there is none) to within `WAIT_SPIN_GUARD` of the
/// deadline, then a CPU spin for the rest. Returns how late it woke (µs).
pub(super) fn wait_precise(
    next: Instant,
    timer: Option<&HiResTimer>,
    wake: &(Mutex<()>, Condvar),
    running: &AtomicBool,
) -> u32 {
    let sleep_until = next.checked_sub(WAIT_SPIN_GUARD).unwrap_or(next);
    match timer {
        Some(t) => {
            while running.load(Ordering::Relaxed) {
                let now = Instant::now();
                if now >= sleep_until {
                    break;
                }
                let remaining = sleep_until - now;
                if !t.wait(remaining) {
                    std::thread::sleep(remaining);
                }
            }
        }
        None => wait_coarse(sleep_until, wake, running),
    }
    while running.load(Ordering::Relaxed) && Instant::now() < next {
        std::hint::spin_loop();
    }
    Instant::now().saturating_duration_since(next).as_micros() as u32
}

/// Wait on the condvar until `until`, or until `stop` wakes it. The whole wait
/// with no wheel open; the fallback for the first part of `wait_precise`.
pub(super) fn wait_coarse(until: Instant, wake: &(Mutex<()>, Condvar), running: &AtomicBool) {
    let mut guard = wake.0.lock().unwrap_or_else(|e| e.into_inner());
    while running.load(Ordering::Relaxed) {
        let now = Instant::now();
        if now >= until {
            break;
        }
        let (g, _) = wake.1.wait_timeout(guard, until - now).unwrap_or_else(|e| e.into_inner());
        guard = g;
    }
}

#[cfg(test)]
mod tests {
    /// The high-resolution timer is direct FFI, so a wrong signature would only
    /// show up as a silent fallback on the wheel. Skipped where the OS does not
    /// offer it (the engine falls back to the condvar there anyway).
    #[cfg(windows)]
    #[test]
    fn high_resolution_timer_waits_without_error() {
        use std::time::{Duration, Instant};
        if let Some(t) = super::hrtimer::HiResTimer::create() {
            let start = Instant::now();
            assert!(t.wait(Duration::from_millis(2)));
            assert!(start.elapsed() >= Duration::from_millis(1));
        }
    }
}
