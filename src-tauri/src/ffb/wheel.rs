//! Force-feedback output to a DirectInput wheel via SDL2's haptic API. A direct
//! port of the C++ `WheelOutput` (`output/wheel_output.cpp`): a constant-force
//! effect (mandatory main torque) plus optional damper (friction) and sine
//! (rumble) effects, updated per frame.
//!
//! SDL is not thread-safe, so every function here runs on the single FFB thread
//! that owns the `WheelOutput` — it is never sent across threads.
//!
//! **Another app can stop our effects without invalidating our handle, and
//! nothing here would otherwise notice.** SDL grabs the wheel `DISCL_EXCLUSIVE |
//! DISCL_BACKGROUND`; when the game boots and acquires it exclusively in the
//! FOREGROUND, Windows unacquires ours and DirectInput stops every effect that
//! was playing. `SDL_HapticUpdateEffect` then quietly unacquires, re-sets the
//! cooperative level, re-acquires and retries `SetParameters`
//! (`SDL_dinputhaptic.c:1016-1030`), so the per-frame `send` keeps returning
//! success — but nothing ever re-issues the `Start`, and `SDL_HapticRunEffect`
//! has no such retry. The wheel is left at zero force behind a live handle, an
//! empty error string and a green light in the UI, which is exactly the state
//! the driver had to fix by hand with a deselect/reselect. `poll_health` is the
//! missing half: it asks the device whether the effect is really playing, and
//! re-arms it when it isn't.

use std::ffi::CStr;
use std::time::{Duration, Instant};

use sdl2::sys as sys;

use super::settings::{clampf, FfbSignals};

const SDL_FORCE_MAX: i32 = 32767;
const LVL_UNSET: i32 = i32::MIN;

/// Consecutive re-arms the driver REFUSED before we stop trusting the handle
/// itself and reopen from a fresh enumeration.
const REFUSALS_BEFORE_REOPEN: u32 = 4;
/// Floor on how often a full reopen may be attempted. What it recovers from —
/// another app holding the wheel — can last a whole game boot, and hammering
/// `SDL_HapticOpen` through that would be pure driver churn.
const REOPEN_BACKOFF: Duration = Duration::from_secs(3);

/// The self-repair escalation policy, kept apart from the SDL calls so it can be
/// exercised without a wheel on the desk.
struct Repair {
    /// Does this device's driver answer `GetEffectStatus` truthfully? SDL flags
    /// every DirectInput device as supporting the query (`SDL_dinputhaptic.c:405`,
    /// "Status is always supported") without ever asking the driver, so a device
    /// that reports "stopped" for an effect we have just started is one whose
    /// query is broken. Acting on that answer would tear down a wheel that works
    /// perfectly — the opposite of the bug this exists to fix — so until the
    /// device gives one honest "playing" we take no repair action at all.
    trusted: bool,
    /// Consecutive re-arms the driver REFUSED. A refused `Start` means a stale
    /// handle (the base re-enumerated); a device that is merely unacquired
    /// accepts it, which is why a refusal is what escalates and a stopped
    /// effect on its own is not.
    refused: u32,
    last_reopen: Option<Instant>,
}

impl Repair {
    fn new() -> Repair {
        Repair { trusted: false, refused: 0, last_reopen: None }
    }

    /// Seed `trusted` from a probe taken when the answer is already known —
    /// right after a `Start` that returned OK.
    fn calibrate(&mut self, playing: bool) {
        self.trusted = playing;
        self.refused = 0;
    }

    /// The device reports its effect playing, which also proves the query works.
    fn alive(&mut self) {
        self.trusted = true;
        self.refused = 0;
    }

    /// Record a re-arm the driver refused. True when it is time to stop trusting
    /// the handle and reopen the device instead.
    fn refused_rearm(&mut self) -> bool {
        self.refused = self.refused.saturating_add(1);
        self.refused >= REFUSALS_BEFORE_REOPEN && self.may_reopen()
    }

    fn may_reopen(&self) -> bool {
        self.last_reopen.map_or(true, |t| t.elapsed() >= REOPEN_BACKOFF)
    }

    fn reopened(&mut self) {
        self.last_reopen = Some(Instant::now());
    }

    /// The driver deselected the wheel: forget everything learned about it.
    fn forget(&mut self) {
        *self = Repair::new();
    }
}

fn finite_or_zero(v: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

// ── Effect builders ──
// Every effect is built here, for both its creation and its per-tick updates, so
// the two can never disagree about a field again (they did: see the direction).

/// A force along the first (steering) axis. It MUST be set explicitly: a zeroed
/// `SDL_HapticDirection` has type 0, which is `SDL_HAPTIC_POLAR`, and SDL hands
/// that to DirectInput as `DIEFF_POLAR` with one axis (`SDL_dinputhaptic.c:571`).
/// DirectInput only accepts polar directions on two-axis effects, so a
/// single-axis base — a Simucube, most direct-drive wheels — refuses the effect
/// outright. That is how the damper silently never existed on the dev machine's
/// Simucube 2 Sport, whose caps report DAMPER all along.
fn steering_direction() -> sys::SDL_HapticDirection {
    let mut d: sys::SDL_HapticDirection = unsafe { std::mem::zeroed() };
    d.type_ = sys::SDL_HAPTIC_CARTESIAN as u8;
    d.dir[0] = 1;
    d
}

/// The main torque. `level` is the signed force, full scale ±32767.
fn constant_effect(level: i16) -> sys::SDL_HapticEffect {
    let mut c: sys::SDL_HapticConstant = unsafe { std::mem::zeroed() };
    c.type_ = sys::SDL_HAPTIC_CONSTANT as u16;
    c.direction = steering_direction();
    c.length = sys::SDL_HAPTIC_INFINITY;
    c.level = level;
    let mut e: sys::SDL_HapticEffect = unsafe { std::mem::zeroed() };
    e.constant = c;
    e
}

/// The damper. `coeff` is how hard it resists per unit of wheel speed (0..32767);
/// `sat` caps the force it may produce at all, on SDL's 0..0xFFFF scale. The cap
/// is what makes Max Output bind on a force the BASE computes: the coefficient
/// alone says nothing about how hard a fast hand movement gets pushed back.
fn damper_effect(coeff: i16, sat: u16) -> sys::SDL_HapticEffect {
    condition_effect(sys::SDL_HAPTIC_DAMPER, coeff, sat)
}

/// The friction effect: Coulomb friction, a resistance to turning that does
/// not depend on how fast the wheel turns — the steering column's low-speed
/// weight. Same coefficient/saturation meaning as the damper.
fn friction_effect(coeff: i16, sat: u16) -> sys::SDL_HapticEffect {
    condition_effect(sys::SDL_HAPTIC_FRICTION, coeff, sat)
}

/// A condition effect (damper, friction …) — the base computes the force from
/// its own encoder, the coefficient and the saturation.
fn condition_effect(kind: u32, coeff: i16, sat: u16) -> sys::SDL_HapticEffect {
    let mut c: sys::SDL_HapticCondition = unsafe { std::mem::zeroed() };
    c.type_ = kind as u16;
    c.direction = steering_direction();
    c.length = sys::SDL_HAPTIC_INFINITY;
    for a in 0..3 {
        c.right_coeff[a] = coeff;
        c.left_coeff[a] = coeff;
        c.right_sat[a] = sat;
        c.left_sat[a] = sat;
    }
    let mut e: sys::SDL_HapticEffect = unsafe { std::mem::zeroed() };
    e.condition = c;
    e
}

/// The rumble sine. `period_ms` is the wave period, `magnitude` its peak force.
fn sine_effect(magnitude: i16, period_ms: u16) -> sys::SDL_HapticEffect {
    let mut p: sys::SDL_HapticPeriodic = unsafe { std::mem::zeroed() };
    p.type_ = sys::SDL_HAPTIC_SINE as u16;
    p.direction = steering_direction();
    p.period = period_ms;
    p.magnitude = magnitude;
    p.length = sys::SDL_HAPTIC_INFINITY;
    let mut e: sys::SDL_HapticEffect = unsafe { std::mem::zeroed() };
    e.periodic = p;
    e
}

/// A 0..1 force cap on SDL's 0..0xFFFF saturation scale. This used to be fixed at
/// 32767 — half of that scale — so the damper topped out at 50% of the base's
/// force whatever Max Output said.
fn sat_level(cap: f32) -> u16 {
    (clampf(finite_or_zero(cap), 0.0, 1.0) * u16::MAX as f32).round() as u16
}

/// Start an effect so that it never ends on its own. `SDL_HAPTIC_INFINITY` as a
/// LENGTH does not reach DirectInput as "infinite": SDL multiplies it by 1000 in
/// 32-bit unsigned maths (`SDL_dinputhaptic.c:679`), which wraps to 4,294,966,296
/// µs, so with one iteration every effect was really a single ~71.6-minute run —
/// a dropout waiting at the end of a long race. As an ITERATION count, SDL maps
/// it to DirectInput's `INFINITE` (`SDL_dinputhaptic.c:1052`), so the effect
/// repeats for as long as it is not stopped.
unsafe fn run_forever(h: *mut sys::SDL_Haptic, id: i32) -> i32 {
    sys::SDL_HapticRunEffect(h, id, sys::SDL_HAPTIC_INFINITY)
}

fn sdl_error() -> String {
    unsafe {
        let p = sys::SDL_GetError();
        if p.is_null() {
            String::new()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }
}

#[derive(Clone, serde::Serialize)]
pub struct DeviceInfo {
    pub index: i32,
    pub name: String,
}

pub struct WheelOutput {
    inited: bool,
    haptic: *mut sys::SDL_Haptic,
    active_idx: i32,
    eff_constant: i32,
    eff_damper: i32,
    eff_friction: i32,
    eff_sine: i32,
    last_constant_lvl: i32,
    last_damper_lvl: i32,
    last_damper_sat: i32,
    last_friction_lvl: i32,
    last_friction_sat: i32,
    last_sine_lvl: i32,
    last_sine_period: i32,
    devices: Vec<DeviceInfo>,
    error: String,
    /// The device the driver chose, remembered by NAME so an involuntary loss
    /// can be repaired without the UI doing anything. A name, not an index,
    /// because a base that re-enumerates comes back wherever the new list puts
    /// it. Cleared only by an explicit `release_device`.
    desired: Option<String>,
    /// Is the main effect actually playing? `is_open` only says the handle is
    /// non-null, which stays true right through a steal.
    healthy: bool,
    repair: Repair,
    /// Return code of the last constant-force update. SDL re-acquires inside
    /// that call, so a 0 here alongside a dead wheel is the signature of a base
    /// that is registered and listening but not producing force.
    last_send_rc: i32,
}

impl WheelOutput {
    pub fn new() -> WheelOutput {
        WheelOutput {
            inited: false,
            haptic: std::ptr::null_mut(),
            active_idx: -1,
            eff_constant: -1,
            eff_damper: -1,
            eff_friction: -1,
            eff_sine: -1,
            last_constant_lvl: LVL_UNSET,
            last_damper_lvl: LVL_UNSET,
            last_damper_sat: LVL_UNSET,
            last_friction_lvl: LVL_UNSET,
            last_friction_sat: LVL_UNSET,
            last_sine_lvl: LVL_UNSET,
            last_sine_period: LVL_UNSET,
            devices: Vec::new(),
            error: String::new(),
            desired: None,
            healthy: false,
            repair: Repair::new(),
            last_send_rc: 0,
        }
    }

    pub fn init(&mut self) -> bool {
        unsafe {
            sys::SDL_SetMainReady();
            sys::SDL_SetHint(c"SDL_JOYSTICK_ALLOW_BACKGROUND_EVENTS".as_ptr(), c"1".as_ptr());

            if sys::SDL_Init(sys::SDL_INIT_JOYSTICK | sys::SDL_INIT_HAPTIC) != 0 {
                self.error = format!("SDL_Init failed: {}", sdl_error());
                return false;
            }
            self.inited = true;
            self.enumerate();
            true
        }
    }

    /// Enumerate by haptic index. Many DD bases appear here even when the steering
    /// device reports non-haptic.
    pub fn enumerate(&mut self) {
        self.devices.clear();
        if !self.inited {
            return;
        }
        unsafe {
            sys::SDL_JoystickUpdate();
            let n = sys::SDL_NumHaptics();
            for i in 0..n {
                let nm = sys::SDL_HapticName(i);
                let name = if nm.is_null() {
                    "Unknown device".to_string()
                } else {
                    CStr::from_ptr(nm).to_string_lossy().into_owned()
                };
                self.devices.push(DeviceInfo { index: i, name });
            }
        }
    }

    pub fn devices(&self) -> Vec<DeviceInfo> {
        self.devices.clone()
    }

    pub fn active_index(&self) -> i32 {
        self.active_idx
    }

    pub fn device_name(&self) -> Option<String> {
        self.devices
            .iter()
            .find(|d| d.index == self.active_idx)
            .map(|d| d.name.clone())
    }

    pub fn last_error(&self) -> String {
        self.error.clone()
    }

    pub fn is_open(&self) -> bool {
        !self.haptic.is_null()
    }

    /// Open AND actually producing force. The distinction is the whole point of
    /// `poll_health`: a stolen device stays "open" forever.
    pub fn is_healthy(&self) -> bool {
        !self.haptic.is_null() && self.healthy
    }

    /// Did the open device accept the damper (friction) effect? The FFB tab says
    /// so when it didn't — a refused effect used to be invisible, which is how the
    /// Damper slider did nothing on a Simucube without anyone being told.
    pub fn has_damper(&self) -> bool {
        !self.haptic.is_null() && self.eff_damper >= 0
    }

    /// Did the open device accept the friction effect (low-speed weight)? Without
    /// it the weight is folded into the damper instead.
    pub fn has_friction(&self) -> bool {
        !self.haptic.is_null() && self.eff_friction >= 0
    }

    /// Did the open device accept the sine (rumble) effect?
    pub fn has_sine(&self) -> bool {
        !self.haptic.is_null() && self.eff_sine >= 0
    }

    pub fn open_device(&mut self, index: i32) -> Result<String, String> {
        self.close_device();
        // Drop the old choice before we know the new one takes — otherwise a
        // failed switch from A to B would leave the recovery path quietly
        // putting A back behind the driver's back.
        self.desired = None;
        if index < 0 || index as usize >= self.devices.len() {
            self.error = "Invalid device index".to_string();
            return Err(self.error.clone());
        }
        let haptic_index = self.devices[index as usize].index;
        let dev_name = self.devices[index as usize].name.clone();
        let caps;
        unsafe {
            let h = sys::SDL_HapticOpen(haptic_index);
            if h.is_null() {
                self.error = format!(
                    "Could not open force feedback: {}. Close your wheel's tuning software and any \
                     game using the wheel, set in-game FFB to 0%, then try again.",
                    sdl_error()
                );
                return Err(self.error.clone());
            }

            caps = sys::SDL_HapticQuery(h);
            if caps & sys::SDL_HAPTIC_CONSTANT == 0 {
                self.error = "Device does not support constant-force FFB (required).".to_string();
                sys::SDL_HapticClose(h);
                return Err(self.error.clone());
            }

            sys::SDL_HapticSetAutocenter(h, 0);
            sys::SDL_HapticSetGain(h, 100);

            // ── Constant force (main torque) — mandatory ──
            let mut cf = constant_effect(0);
            self.eff_constant = sys::SDL_HapticNewEffect(h, &mut cf);
            if self.eff_constant < 0 {
                self.error = format!("Failed to upload constant-force effect: {}", sdl_error());
                sys::SDL_HapticClose(h);
                return Err(self.error.clone());
            }
            if run_forever(h, self.eff_constant) < 0 {
                self.error = format!("Failed to start constant-force effect: {}", sdl_error());
                sys::SDL_HapticDestroyEffect(h, self.eff_constant);
                self.eff_constant = -1;
                sys::SDL_HapticClose(h);
                return Err(self.error.clone());
            }

            // ── Damper (friction) and sine (rumble) — optional ──
            // Optional, but a refusal is logged at WARN (kept in release builds)
            // and reported through `has_damper`/`has_sine`: the damper being
            // refused used to be silent, so nobody knew it was missing.
            if caps & sys::SDL_HAPTIC_DAMPER != 0 {
                let mut dp = damper_effect(0, 0);
                self.eff_damper = Self::start_optional(h, &mut dp, "damper", &dev_name);
            }
            if caps & sys::SDL_HAPTIC_FRICTION != 0 {
                let mut fr = friction_effect(0, 0);
                self.eff_friction = Self::start_optional(h, &mut fr, "friction", &dev_name);
            }
            if caps & sys::SDL_HAPTIC_SINE != 0 {
                let mut si = sine_effect(0, 50); // 20 Hz until the first rumble
                self.eff_sine = Self::start_optional(h, &mut si, "sine", &dev_name);
            }

            self.haptic = h;
            self.active_idx = index;
            self.error.clear();
            self.last_constant_lvl = LVL_UNSET;
            self.last_damper_lvl = LVL_UNSET;
            self.last_damper_sat = LVL_UNSET;
            self.last_friction_lvl = LVL_UNSET;
            self.last_friction_sat = LVL_UNSET;
            self.last_sine_lvl = LVL_UNSET;
            self.last_sine_period = LVL_UNSET;
            self.healthy = true;
        }
        // Calibrate the liveness probe while the answer is known: the constant
        // effect was started a few lines up and its `Start` returned OK, so a
        // device reporting it stopped is one whose driver doesn't implement the
        // query. A later positive re-promotes it, so a one-off false negative
        // here costs nothing permanent.
        let playing = self.effect_playing();
        self.repair.calibrate(playing);
        // Stamp the reopen clock on a deliberate open too, so a trigger that
        // fires moments later (telemetry waking up as the app starts) can't
        // immediately tear down a device the driver just chose.
        self.repair.reopened();
        self.desired = self.device_name();
        let name = self.device_name().unwrap_or_default();
        log::info!(
            "[ffb] opened \"{name}\": caps=0x{caps:08x} constant={} damper={} friction={} sine={} \
             statusAfterStart={} (trusted={})",
            self.eff_constant,
            self.eff_damper,
            self.eff_friction,
            self.eff_sine,
            self.effect_status(self.eff_constant),
            self.repair.trusted,
        );
        Ok(name)
    }

    /// Upload and start one optional effect. -1 when the device refuses the
    /// upload, with SDL's reason logged at WARN. A refused START keeps the effect,
    /// as it always has, so a later `rearm` can still bring it up, but that is
    /// logged too.
    unsafe fn start_optional(
        h: *mut sys::SDL_Haptic,
        e: &mut sys::SDL_HapticEffect,
        what: &str,
        dev: &str,
    ) -> i32 {
        let id = sys::SDL_HapticNewEffect(h, e);
        if id < 0 {
            log::warn!("[ffb] \"{dev}\" refused the {what} effect: {}", sdl_error());
            sys::SDL_ClearError();
            return -1;
        }
        if run_forever(h, id) < 0 {
            log::warn!("[ffb] \"{dev}\" would not start the {what} effect: {}", sdl_error());
            sys::SDL_ClearError();
        }
        id
    }

    /// What the DEVICE says about one effect: 1 = playing, 0 = stopped, -1 =
    /// the query failed (we hold the handle but are no longer acquired).
    fn effect_status(&self, id: i32) -> i32 {
        if self.haptic.is_null() || id < 0 {
            return -1;
        }
        let r = unsafe { sys::SDL_HapticGetEffectStatus(self.haptic, id) };
        if r < 0 {
            // A failed query leaves its reason in SDL's global error slot; wipe
            // it so `send`'s next error read can't mistake it for a send fault.
            unsafe { sys::SDL_ClearError() };
        }
        r
    }

    /// Only a positive counts as alive.
    fn effect_playing(&self) -> bool {
        self.effect_status(self.eff_constant) == 1
    }

    /// What the device reports right now, for the log: (constant, sine, trusted,
    /// last send rc). Every field is a raw driver answer, not our belief about
    /// it — the whole point is to see where the two diverge.
    pub fn diag(&self) -> (i32, i32, bool, i32) {
        (
            self.effect_status(self.eff_constant),
            self.effect_status(self.eff_sine),
            self.repair.trusted,
            self.last_send_rc,
        )
    }

    /// The programmatic equivalent of the driver deselecting the wheel and
    /// selecting it again: a full close, re-enumerate and reopen. Coarser than
    /// re-arming, and the only thing known to revive a base that another app has
    /// taken — a `Start` on the old handle is not enough on every device. The
    /// backoff keeps it from firing on the heels of a deliberate open.
    pub fn reacquire(&mut self, why: &str) -> bool {
        if self.desired.is_none() || !self.repair.may_reopen() {
            return false;
        }
        log::info!("[ffb] re-acquiring the wheel ({why})");
        self.reopen_desired();
        let ok = self.is_open();
        log::info!(
            "[ffb] re-acquire {}: open={} status={:?}",
            if ok { "done" } else { "FAILED" },
            ok,
            self.diag()
        );
        ok
    }

    /// Re-issue `Start` for every live effect. Cheap, idempotent, and the whole
    /// repair when the device was merely unacquired — by the time this runs the
    /// per-frame `send` has already driven SDL's re-acquire path, so the `Start`
    /// lands. Returns false only if the driver REFUSED it, which means the
    /// handle is stale rather than just unacquired.
    fn rearm(&mut self) -> bool {
        if self.haptic.is_null() {
            return false;
        }
        let mut ok = true;
        unsafe {
            for id in [self.eff_constant, self.eff_damper, self.eff_friction, self.eff_sine] {
                if id >= 0 && run_forever(self.haptic, id) < 0 {
                    ok = false;
                }
            }
            // Device-level properties do not survive a re-acquire — without
            // this the base comes back with ITS OWN autocentre spring fighting
            // our forces, which feels like the app is the thing misbehaving.
            sys::SDL_HapticSetAutocenter(self.haptic, 0);
            sys::SDL_HapticSetGain(self.haptic, 100);
        }
        // The constant/damper/sine sends skip the driver while their level is
        // unchanged; after a restart the device's copy is not what those caches
        // believe, so drop them and let the next frame re-push real values.
        self.last_constant_lvl = LVL_UNSET;
        self.last_damper_lvl = LVL_UNSET;
        self.last_damper_sat = LVL_UNSET;
        self.last_friction_lvl = LVL_UNSET;
        self.last_friction_sat = LVL_UNSET;
        self.last_sine_lvl = LVL_UNSET;
        self.last_sine_period = LVL_UNSET;
        ok
    }

    fn snapshot(&self) -> (bool, bool, i32) {
        (self.healthy, self.is_open(), self.active_idx)
    }

    /// Close and reopen the remembered device from a fresh enumeration — the
    /// only cure for a handle whose device re-enumerated underneath it.
    fn reopen_desired(&mut self) {
        let Some(name) = self.desired.clone() else {
            return;
        };
        self.repair.reopened();
        self.close_device();
        self.enumerate();
        match self.devices.iter().position(|d| d.name == name) {
            Some(pos) => {
                if self.open_device(pos as i32).is_err() {
                    // Keep the choice so the next probe tries again: whatever
                    // holds the wheel is usually just mid-boot, and the open
                    // succeeds a few seconds later on its own.
                    self.desired = Some(name.clone());
                    self.error = format!(
                        "Lost \"{name}\" to another app - retrying. If the game took the \
                         wheel, set its in-game FFB strength to 0%."
                    );
                }
            }
            None => {
                self.error = format!(
                    "Lost contact with \"{name}\" and it is no longer listed. Power-cycle \
                     the base, then click Rescan."
                );
            }
        }
    }

    /// Low-rate liveness probe + self-repair. Call it a couple of times a second
    /// from the FFB loop and always AFTER `send`, which is what drives SDL's
    /// re-acquire and so decides whether the `Start` in here can land. Returns
    /// true on a status change or repair, even if repair immediately succeeds.
    pub fn poll_health(&mut self, testing: bool) -> bool {
        let before = self.snapshot();

        if self.haptic.is_null() {
            // Nothing to probe. If a device the driver chose was lost rather
            // than closed, keep trying to get it back — whatever took it is
            // usually just mid-boot and gives it up again.
            if self.desired.is_some() && self.repair.may_reopen() {
                self.reopen_desired();
            }
            return before != self.snapshot();
        }

        if self.effect_playing() {
            self.repair.alive();
            self.healthy = true;
            // `send` only ever records the FIRST failure since the last clear,
            // so an error sitting here while the device demonstrably plays is by
            // definition from an outage that has already passed.
            self.error.clear();
            return before != self.snapshot();
        }

        if !self.repair.trusted {
            return before != self.snapshot();
        }

        // The main effect has stopped while we still hold the handle: something
        // took the device, almost always the game acquiring it as it boots.
        self.healthy = false;
        // Never restart a stored test level on a reacquired device.
        if testing {
            self.send(&FfbSignals::default());
        }
        if self.rearm() {
            if self.effect_playing() {
                self.repair.alive();
                self.healthy = true;
                self.error.clear();
            }
        } else if self.repair.refused_rearm() {
            self.reopen_desired();
        }
        true
    }

    fn release_effects(&mut self) {
        if self.haptic.is_null() {
            return;
        }
        unsafe {
            let drop_eff = |id: &mut i32| {
                if *id >= 0 {
                    sys::SDL_HapticStopEffect(self.haptic, *id);
                    sys::SDL_HapticDestroyEffect(self.haptic, *id);
                    *id = -1;
                }
            };
            drop_eff(&mut self.eff_constant);
            drop_eff(&mut self.eff_damper);
            drop_eff(&mut self.eff_friction);
            drop_eff(&mut self.eff_sine);
        }
    }

    /// Close the handle but REMEMBER the choice, so `poll_health` can put it
    /// back. The driver-facing "turn this wheel off" is `release_device`.
    pub fn close_device(&mut self) {
        self.release_effects();
        if !self.haptic.is_null() {
            unsafe { sys::SDL_HapticClose(self.haptic) };
            self.haptic = std::ptr::null_mut();
        }
        self.active_idx = -1;
        self.healthy = false;
    }

    /// The driver deselected the wheel: close it and stop trying to get it back.
    pub fn release_device(&mut self) {
        self.desired = None;
        self.repair.forget();
        self.close_device();
    }

    /// Per-frame send (called from the FFB loop).
    pub fn send(&mut self, sig: &FfbSignals) {
        if self.haptic.is_null() {
            return;
        }
        unsafe {
            // Constant force — main torque. Skip the driver round-trip if the
            // quantised level is unchanged; a running effect holds its level.
            if self.eff_constant >= 0 {
                let lvl = (clampf(finite_or_zero(sig.torque), -1.0, 1.0) * SDL_FORCE_MAX as f32) as i32;
                let lvl = lvl.clamp(-SDL_FORCE_MAX, SDL_FORCE_MAX);
                if lvl != self.last_constant_lvl {
                    let mut e = constant_effect(lvl as i16);
                    self.last_send_rc = sys::SDL_HapticUpdateEffect(self.haptic, self.eff_constant, &mut e);
                    if self.last_send_rc < 0 && self.error.is_empty() {
                        self.error = format!("SDL_HapticUpdateEffect: {}", sdl_error());
                    }
                    // Only cache a level the device actually ACCEPTED. Caching a
                    // failed send is how a force gets stranded on the wheel: if
                    // the send that failed was the safety release (torque 0.0 →
                    // lvl 0) because the game had just stolen the device, the
                    // cache then claims 0, the base still holds its last level,
                    // and every later tick computes 0, matches the cache and
                    // skips the send — forever, since only rearm()/open_device()
                    // clear it and poll_health won't rearm an untrusted device.
                    if self.last_send_rc >= 0 {
                        self.last_constant_lvl = lvl;
                    }
                }
            }

            // Damper — friction. Skip the driver round-trip if neither the
            // coefficient nor the force cap moved.
            if self.eff_damper >= 0 {
                // A base without a friction effect gets the low-speed weight
                // through the damper instead — not the same feel (it only
                // resists while the wheel is moving), but weight all the same.
                let folded = if self.eff_friction < 0 { finite_or_zero(sig.coulomb) } else { 0.0 };
                let coeff = (clampf(finite_or_zero(sig.friction) + folded, 0.0, 1.0) * SDL_FORCE_MAX as f32) as i32;
                let sat = sat_level(sig.damper_sat) as i32;
                if coeff != self.last_damper_lvl || sat != self.last_damper_sat {
                    let mut e = damper_effect(coeff as i16, sat as u16);
                    // Same rule as the constant channel, and the return code was
                    // being discarded entirely here.
                    if sys::SDL_HapticUpdateEffect(self.haptic, self.eff_damper, &mut e) >= 0 {
                        self.last_damper_lvl = coeff;
                        self.last_damper_sat = sat;
                    } else if self.error.is_empty() {
                        self.error = format!("SDL_HapticUpdateEffect (damper): {}", sdl_error());
                    }
                }
            }

            // Friction — the steering column's low-speed weight. Same skip rule.
            if self.eff_friction >= 0 {
                let coeff = (clampf(finite_or_zero(sig.coulomb), 0.0, 1.0) * SDL_FORCE_MAX as f32) as i32;
                let sat = sat_level(sig.damper_sat) as i32;
                if coeff != self.last_friction_lvl || sat != self.last_friction_sat {
                    let mut e = friction_effect(coeff as i16, sat as u16);
                    if sys::SDL_HapticUpdateEffect(self.haptic, self.eff_friction, &mut e) >= 0 {
                        self.last_friction_lvl = coeff;
                        self.last_friction_sat = sat;
                    } else if self.error.is_empty() {
                        self.error = format!("SDL_HapticUpdateEffect (friction): {}", sdl_error());
                    }
                }
            }

            // Sine — rumble. Only re-latch the pitch when a rumble episode starts
            // (silent → audible); while audible, update magnitude only (re-sending a
            // changed period to a playing effect makes some drivers mute it).
            if self.eff_sine >= 0 {
                let mag = (clampf(finite_or_zero(sig.rumble), 0.0, 1.0) * SDL_FORCE_MAX as f32) as i32;
                let hzf = clampf(finite_or_zero(sig.rumble_hz), 5.0, 80.0);
                let period = ((1000.0 / hzf + 0.5) as i32).clamp(12, 200);
                if self.last_sine_period == LVL_UNSET || (mag > 0 && self.last_sine_lvl <= 0) {
                    self.last_sine_period = period;
                }
                if mag != self.last_sine_lvl {
                    let mut e = sine_effect(mag as i16, self.last_sine_period as u16);
                    if sys::SDL_HapticUpdateEffect(self.haptic, self.eff_sine, &mut e) >= 0 {
                        self.last_sine_lvl = mag;
                    } else if self.error.is_empty() {
                        self.error = format!("SDL_HapticUpdateEffect (rumble): {}", sdl_error());
                    }
                }
            }
        }
    }
}

impl Drop for WheelOutput {
    fn drop(&mut self) {
        self.release_device();
        if self.inited {
            unsafe {
                sys::SDL_QuitSubSystem(sys::SDL_INIT_JOYSTICK | sys::SDL_INIT_HAPTIC);
                sys::SDL_Quit();
            }
            self.inited = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_whose_driver_lies_is_never_repaired() {
        // Calibration runs immediately after a `Start` that returned OK, so a
        // "stopped" answer there means the query is broken, not the wheel.
        // Repairing on it would close and reopen a working base every few
        // seconds — a far worse bug than the one being fixed.
        let mut r = Repair::new();
        r.calibrate(false);
        assert!(!r.trusted);
    }

    #[test]
    fn one_honest_answer_promotes_a_device_to_trusted() {
        // Calibration can miss if the wheel is taken in the window between
        // opening it and the first probe, so a later positive has to promote —
        // otherwise a one-off false negative disables repair for the session.
        let mut r = Repair::new();
        r.calibrate(false);
        r.alive();
        assert!(r.trusted);
    }

    #[test]
    fn reopening_waits_for_repeated_refusals() {
        let mut r = Repair::new();
        r.calibrate(true);
        for i in 1..REFUSALS_BEFORE_REOPEN {
            assert!(!r.refused_rearm(), "escalated after only {i} refusal(s)");
        }
        assert!(r.refused_rearm());
    }

    #[test]
    fn a_re_arm_that_takes_resets_the_escalation() {
        // Re-arms that keep working must never accumulate into a reopen: a
        // wheel repaired every time is a wheel that is fine.
        let mut r = Repair::new();
        r.calibrate(true);
        for _ in 0..REFUSALS_BEFORE_REOPEN * 3 {
            assert!(!r.refused_rearm());
            r.alive();
        }
    }

    /// A zeroed direction is `SDL_HAPTIC_POLAR`, which DirectInput refuses on a
    /// single-axis base: that is how the damper never existed on a Simucube.
    /// Every builder — used for creation AND for each update — must point along
    /// the steering axis, and must ask for an effect that never ends.
    #[test]
    fn every_effect_points_along_the_steering_axis() {
        let c = constant_effect(1234);
        let d = damper_effect(500, u16::MAX);
        let s = sine_effect(-300, 36);
        unsafe {
            assert_eq!(c.constant.type_, sys::SDL_HAPTIC_CONSTANT as u16);
            assert_eq!(c.constant.direction.type_, sys::SDL_HAPTIC_CARTESIAN as u8);
            assert_eq!(c.constant.direction.dir[0], 1);
            assert_eq!(c.constant.length, sys::SDL_HAPTIC_INFINITY);
            assert_eq!(c.constant.level, 1234);

            assert_eq!(d.condition.type_, sys::SDL_HAPTIC_DAMPER as u16);
            assert_eq!(d.condition.direction.type_, sys::SDL_HAPTIC_CARTESIAN as u8);
            assert_eq!(d.condition.direction.dir[0], 1);
            assert_eq!(d.condition.length, sys::SDL_HAPTIC_INFINITY);
            assert_eq!((d.condition.right_coeff[0], d.condition.left_coeff[0]), (500, 500));

            let f = friction_effect(700, u16::MAX);
            assert_eq!(f.condition.type_, sys::SDL_HAPTIC_FRICTION as u16);
            assert_eq!(f.condition.direction.type_, sys::SDL_HAPTIC_CARTESIAN as u8);
            assert_eq!(f.condition.direction.dir[0], 1);
            assert_eq!(f.condition.length, sys::SDL_HAPTIC_INFINITY);
            assert_eq!((f.condition.right_coeff[0], f.condition.left_sat[0]), (700, u16::MAX));

            assert_eq!(s.periodic.type_, sys::SDL_HAPTIC_SINE as u16);
            assert_eq!(s.periodic.direction.type_, sys::SDL_HAPTIC_CARTESIAN as u8);
            assert_eq!(s.periodic.direction.dir[0], 1);
            assert_eq!((s.periodic.period, s.periodic.magnitude), (36, -300));
        }
    }

    /// The damper's force cap used to be 32767 on SDL's 0..0xFFFF scale — 50% of
    /// the base whatever Max Output said. It now spans the whole scale and
    /// follows the cap it is given.
    #[test]
    fn the_damper_cap_spans_the_whole_saturation_scale() {
        assert_eq!(sat_level(1.0), u16::MAX);
        assert_eq!(sat_level(0.0), 0);
        assert_eq!(sat_level(0.25), 16384);
        assert_eq!(sat_level(3.0), u16::MAX);
        assert_eq!(sat_level(-1.0), 0);
        assert_eq!(sat_level(f32::NAN), 0);
        let d = damper_effect(0, sat_level(1.0));
        unsafe {
            assert_eq!((d.condition.right_sat[0], d.condition.left_sat[0]), (u16::MAX, u16::MAX));
        }
    }

    #[test]
    fn the_backoff_holds_off_a_second_reopen() {
        let mut r = Repair::new();
        r.calibrate(true);
        assert!(r.may_reopen(), "the first attempt has nothing to wait for");
        r.reopened();
        assert!(!r.may_reopen());
        // Refusals keep arriving while another app holds the wheel; none of them
        // may trigger a second reopen until the backoff expires.
        for _ in 0..REFUSALS_BEFORE_REOPEN * 2 {
            assert!(!r.refused_rearm());
        }
    }
}
