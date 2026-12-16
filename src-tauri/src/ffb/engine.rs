//! The FFB compute + real-time output loop. `Engine::compute` is a behavioural
//! port of the C++ `FFBEngine::compute` (`ffb_engine.cpp:93-468`). All SDL usage
//! (via `WheelOutput`) stays on this one thread.
//!
//! **The output loop free-runs on a fixed clock, deliberately decoupled from the
//! telemetry rate.** The game sends UDP at ~60 Hz, and pinning output to those
//! packets held each force value for a whole frame — a staircase on a
//! direct-drive wheel. `compute` reloads the latest snapshot every tick, so the
//! data is always current while the OUTPUT cadence (and every filter inside
//! `compute`) runs at `ffb_update_hz`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arc_swap::{ArcSwap, ArcSwapOption};
use serde::Serialize;

use super::effects::{
    self, BrakeMarker, Osc, RoadEvents, SoftRumble, CUES, CUE_LOCKUP, CUE_REAR_LOCK, CUE_SCRUB, CUE_SPIN,
};
use super::settings::{
    clampf, signf, CollapseMode, FfbSettings, FfbSignals, RumbleRenderer, ScrubTrigger, TyreModel,
    FFB_MAX_HZ, FFB_MIN_HZ, FFB_REARM_MS,
};
use super::filters::{ema_alpha, TorqueSmoother};
use super::predictor::TelemetryPredictor;
use super::rt;
use super::slide_angle::{TyreMemory, BANDS, DRY_GRIP, PEAK_FRAC};
use super::trace::FfbTrace;
use super::wheel::{DeviceInfo, WheelOutput};
use crate::telemetry::state::{mono_secs, now_ms, AppStats, FfbFrame, FfbTelemetry, FFB_PAUSE_FREEZE_MS};
use crate::telemetry::SharedTelemetry;

// Session-type helpers (from C++ `types.h`).
fn session_has_ai_lap_start(t: u8) -> bool {
    t == 9 || t == 14 || t == 18 // One-Shot Q, One-Shot Shootout, Time Trial
}

const PI: f32 = std::f32::consts::PI;

/// Output tick with no wheel open — see the wait at the bottom of the loop.
const IDLE_TICK: Duration = Duration::from_millis(33);

/// How recent a UDP packet has to be for the game to count as "sending".
const TELE_LIVE_MS: i64 = 2_000;
/// How long telemetry must have been quiet before it resuming counts as the
/// game starting up rather than a lull between sessions.
const TELE_COLD_MS: i64 = 30_000;

/// Normalised slip + grip cues, shared by the force computation and the UI
/// gauges so the arc gauges always display exactly what the wheel feels.
/// Returns (front_norm, rear_norm, understeer, oversteer).
fn grip_cues(t: &FfbTelemetry) -> (f32, f32, f32, f32) {
    let slip_scale = 8.0 * (PI / 180.0);
    let front_norm = clampf(t.front_slip_angle / slip_scale, 0.0, 1.0);
    let rear_norm = clampf(t.rear_slip_angle / slip_scale, 0.0, 1.0);
    let understeer = clampf(front_norm - rear_norm * 0.5, 0.0, 1.0);
    let oversteer = clampf(rear_norm - front_norm * 0.3, 0.0, 1.0);
    (front_norm, rear_norm, understeer, oversteer)
}

/// Has the game's physics frame gone stale (paused, or no frames arriving)?
/// Shared by the safety release in `compute` and the run-state gauge so the two
/// can never drift apart on what counts as frozen.
#[inline]
fn frames_frozen(stats: &AppStats, now: i64) -> bool {
    let adv = stats.last_frame_advance_ms.load(Ordering::Relaxed);
    adv == 0 || (now - adv > FFB_PAUSE_FREEZE_MS)
}


/// Slide-onset kick: the sideslip rate's low-pass time constant (s), the rate
/// that earns the full kick (rad/s, ~35°/s), and the kick at full strength.
const SLIDE_RATE_TAU: f32 = 0.035;
const SLIDE_RATE_FULL: f32 = 0.6;
const SLIDE_KICK_MAX: f32 = 0.3;

/// Base-rendered braking weight: damper coefficient added at full brake load.
const BRAKE_DAMPER_GAIN: f32 = 0.5;
/// Low-speed weight: the base's friction coefficient at a standstill, full
/// strength.
const LOW_SPEED_WEIGHT: f32 = 0.5;


/// The wheel of a pair with the larger slip, sign kept — what the gauge shows
/// for an axle now that a one-wheel lock is no longer averaged away.
fn worse_wheel(a: f32, b: f32) -> f32 {
    if a.abs() >= b.abs() {
        a
    } else {
        b
    }
}

/// Each front tyre's share of its steering torque under the aligning model
/// (see `effects::trail_factor`), FL FR, for each tyre's collapse angle in
/// degrees — the setting, or the learned one(s) (`Engine::collapse_degs`).
fn front_trails(t: &FfbTelemetry, collapse_deg: [f32; 2], full_slide_weight: f32) -> [f32; 2] {
    [
        effects::trail_factor(t.front_slip_angles[0], collapse_deg[0].to_radians(), full_slide_weight),
        effects::trail_factor(t.front_slip_angles[1], collapse_deg[1].to_radians(), full_slide_weight),
    ]
}

/// The trail left at the front, weighted by how much force each tyre carries —
/// the TRAIL gauge. Weighted because the unloaded inside tyre can sit at a big
/// slip angle while contributing almost nothing to the wheel.
fn front_trail_gauge(t: &FfbTelemetry, collapse_deg: [f32; 2], full_slide_weight: f32) -> f32 {
    let [tl, tr] = front_trails(t, collapse_deg, full_slide_weight);
    let (wl, wr) = (t.front_lat_forces[0].abs(), t.front_lat_forces[1].abs());
    if wl + wr > 1.0 {
        (tl * wl + tr * wr) / (wl + wr)
    } else {
        0.5 * (tl + tr)
    }
}


/// Live meters for the tab's monitor column (serialized to `ffb_gauges`). Mirrors
/// the data the original app's left column showed: output signals, grip cues, the
/// telemetry grid and driver inputs — so the FFB tab is self-contained.
#[derive(Clone, Copy, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FfbGauges {
    // Output signals.
    pub torque: f32,
    pub friction: f32,
    pub rumble: f32,
    pub rumble_hz: f32,
    pub clip: f32,
    // Grip cues (arc gauges).
    pub understeer: f32,
    pub oversteer: f32,
    pub front_slip: f32,
    pub rear_slip: f32,
    /// Aligning model: the share of steering weight the front tyres' trail still
    /// gives (1 = full, the Weight at Full Slide setting = sliding).
    pub trail: f32,
    /// The collapse angle in use for each front tyre (deg, FL FR), and what the
    /// Auto learner makes of the front tyres: its full-slide angle (0 until it
    /// has one), how far it believes it (0..1) and the peak grip (≈ μ) the same
    /// fit implies. Shown whatever the mode, so Fixed can be compared against
    /// what Auto would do.
    pub collapse_deg: [f32; 2],
    pub slide_learned_deg: f32,
    pub slide_conf: f32,
    pub tyre_grip: f32,
    /// Per Tyre's load bands (`slide_angle::BAND_LOADS_N`, lightest first):
    /// each one's angle (deg, 0 until it has one) and how far it is believed.
    pub slide_band_deg: [f32; BANDS],
    pub slide_band_conf: [f32; BANDS],
    /// How close the front tyres are to their peak grip: each one's slip angle
    /// ÷ the angle where its learned curve peaks, weighted by load (1 = at the
    /// limit, 0 when unloaded) — what the Limit Cue and the tyre-limit scrub
    /// act on. And that peak-grip angle for each front tyre (deg, FL FR).
    pub front_limit: f32,
    pub limit_deg: [f32; 2],
    /// The kind of tyre the learner is on (`TYRE_*`), the grip grip
    /// compensation is using for it, and the multiplier it applies at the
    /// current setting (1 = off or full grip).
    pub tyre: u8,
    pub comp_grip: f32,
    pub grip_gain: f32,
    /// Road & kerb and event effects' level (EFFECTS scope channel), and the
    /// base's low-speed friction coefficient.
    pub effects: f32,
    pub coulomb: f32,
    /// What the kerb and off-track effects are reading: the surface under each
    /// front wheel — shown so a driver can see what the game says while tuning.
    pub surface_fl: u8,
    pub surface_fr: u8,
    /// What the ABS and tyre-damage effects read: ABS assist on, and the
    /// front tyres' damage (%, FL FR).
    pub abs: bool,
    pub tyre_damage: [u8; 2],
    // Telemetry grid.
    pub speed: f32,
    pub lateral_g: f32,
    pub longitudinal_g: f32,
    pub front_force: f32,
    pub vert_load: f32,
    pub sideslip_deg: f32,
    pub front_slip_ratio: f32,
    pub rear_slip_ratio: f32,
    pub peak_force: f32,
    // Driver inputs.
    pub throttle: f32,
    pub brake: f32,
    pub steer: f32,
    // Status.
    pub udp_packets: u64,
    pub session_type: u8,
    pub driver_status: u8,
    pub pit_status: u8,
    pub ai_control: bool,
    // 0 waiting · 1 driving · 2 paused/menu · 3 AI driving · 4 AI start hold.
    pub run_state: u8,
    // Rates and timing diagnostics.
    pub udp_hz: f32,
    pub motion_hz: f32,
    pub ffb_hz: f32,
    pub tick_late_us: f32,
    pub tick_max_late_us: f32,
    pub frame_identifier: u32,
    /// True while the reconstructor is spacing knots by the game's own session
    /// clock; false means it fell back to packet arrival times.
    pub game_clock: bool,
}


/// Device/connection state for the tab (serialized to `ffb_status`).
#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FfbStatus {
    pub device_open: bool,
    /// Open AND actually producing force. `device_open` alone can't say: another
    /// app acquiring the wheel stops our effects behind a still-valid handle,
    /// so a green light keyed on `device_open` lies until the driver notices
    /// there is no FFB. See `WheelOutput::poll_health`.
    pub healthy: bool,
    /// Did the open base accept the damper and the sine? A refused optional
    /// effect used to be silent — the Damper slider did nothing on a Simucube
    /// for as long as this engine existed, and nothing said so.
    pub damper: bool,
    pub friction: bool,
    pub sine: bool,
    pub device_name: Option<String>,
    pub active_index: i32,
    pub enabled: bool,
    pub error: String,
}

/// Commands the tab issues that must run on the SDL/FFB thread. Each device op
/// carries a reply channel so the Tauri command can return the result.
pub enum FfbCommand {
    Enumerate(SyncSender<Vec<DeviceInfo>>),
    Open(i32, SyncSender<Result<String, String>>),
    Close,
    ResetPeak,
    /// Forget what the Auto collapse angle learned (a new car or circuit).
    RelearnSlideAngle,
}

// Renewals can't start a new test, even if an IPC message races a disconnect.
// The output thread only reads one atomic snapshot and never waits on the UI.
const TEST_TTL_MS: i64 = 300;

struct ActiveTest {
    id: u32,
    rumble: bool,
    until: i64,
}

#[derive(Default)]
pub struct TestHold(ArcSwapOption<ActiveTest>);

impl TestHold {
    pub fn start(&self, id: u32, rumble: bool, now: i64) {
        self.0.store(Some(Arc::new(ActiveTest { id, rumble, until: now + TEST_TTL_MS })));
    }

    pub fn renew(&self, id: u32, now: i64) -> bool {
        let previous = self.0.rcu(|old| match old {
            Some(t) if t.id == id && now < t.until =>
                Some(Arc::new(ActiveTest { id, rumble: t.rumble, until: now + TEST_TTL_MS })),
            _ => old.clone(),
        });
        previous.is_some_and(|t| t.id == id && now < t.until)
    }

    pub fn cancel(&self) {
        if self.0.load().is_some() {
            self.0.store(None);
        }
    }

    fn active(&self, now: i64) -> Option<bool> {
        self.0.load().as_ref().filter(|t| now < t.until).map(|t| t.rumble)
    }
}

// General UDP activity says nothing about the age of the actual tyre forces.
// Time the re-arm on received frames, so a single isolated frame can't arm it.
struct MotionFeed {
    predictor: TelemetryPredictor,
    first: f64,
    last: Option<f64>,
}

impl Default for MotionFeed {
    fn default() -> Self {
        Self { predictor: TelemetryPredictor::new(), first: 0.0, last: None }
    }
}

impl MotionFeed {
    fn fresh(&self, now: f64) -> bool {
        self.last.is_some_and(|last| now - last <= FFB_PAUSE_FREEZE_MS as f64 / 1000.0)
    }

    fn push(&mut self, frame: &FfbFrame) -> f32 {
        if !self.fresh(frame.arrival_s) {
            self.predictor = TelemetryPredictor::new();
            self.first = frame.arrival_s;
        }
        self.last = Some(frame.arrival_s);
        self.predictor.push(frame)
    }

    fn ready(&self, now: f64) -> bool {
        self.fresh(now) && self.last.is_some_and(|last| last - self.first >= FFB_REARM_MS as f64 / 1000.0)
    }

    fn at(&self, now: f64) -> FfbTelemetry {
        if self.fresh(now) { self.predictor.at(now) } else { FfbTelemetry::default() }
    }
}

/// Shared handle the app holds: push settings, read gauges/status, send commands.
pub struct FfbHandle {
    pub test: TestHold,
    pub settings: ArcSwap<FfbSettings>,
    pub gauges: ArcSwap<FfbGauges>,
    pub status: ArcSwap<FfbStatus>,
    pub enabled: AtomicBool,
    pub cmd_tx: SyncSender<FfbCommand>,
    pub running: Arc<AtomicBool>,
    pub trace: Mutex<FfbTrace>,
    /// The coach's brake points (fractions of the lap, sorted) for the
    /// brake-marker tick — set by `set_ffb_marks`, empty with no reference or
    /// one the coach won't use.
    pub marks: ArcSwap<Vec<f32>>,
}

// ── The per-loop compute state (C++ `FFBEngine` members) ──
struct Engine {
    /// The torque smoother (step 9): two cascaded poles or a Bessel, as set.
    /// One pole is not enough to bury the game's ~60 Hz force grain without
    /// adding lag; both shapes have a single pole's low-frequency lag with a
    /// second-order rolloff.
    torque_smoother: TorqueSmoother,
    smooth_friction: f32,
    smooth_rumble: f32,
    rumble_hz: f32,
    soft_gain: f32,
    clip_ema: f32,
    prev_steer: f32,
    steer_vel_lp: f32,
    lat_force_lp: f32,
    prev_session_type: u8,
    prev_lap_dist: f32,
    prev_streak: i64,
    last_drop_ms: i64,
    tt_hold_until_ms: i64,
    tt_check_ms: i64,
    tt_pending: bool,
    /// Software rumble (one oscillator per cue) and the Test Rumble oscillator.
    soft_rumble: SoftRumble,
    test_osc: Osc,
    /// Sideslip rate for the slide-onset kick, tracked every tick like the
    /// steering rate so the first tick of a slide never sees a stale value.
    prev_sideslip: f32,
    slip_rate_lp: f32,
    /// The tyre model the peak tracker last measured under: switching models
    /// changes what Full-Scale Force divides, so the old peak stops applying.
    prev_tyre_model: TyreModel,
    /// The last output's base force and software vibration, for the trace.
    out_base: f32,
    out_fx: f32,
    /// Road & kerb and event effects, and a ~50 ms envelope of their output for
    /// the FFB tab's EFFECTS scope channel.
    road: RoadEvents,
    effects_env: f32,
    /// The brake-marker tick, and the marks it fires on (the handle's, loaded
    /// by the thread loop each tick).
    marker: BrakeMarker,
    marks: Arc<Vec<f32>>,
    /// Learns the front tyres' full-slide angle from the game's tyre curve, for
    /// the Auto collapse angle. Fed one sample per GAME frame by the thread loop
    /// (not per output tick — those are reconstructions of the same frames), and
    /// whatever the tyre model, so the FFB tab can show what Auto would use
    /// while a driver is still on Fixed or Classic. Deliberately NOT reset on a
    /// safety release: a pause or a pit stop is no reason to forget the tyres.
    /// One memory per kind of tyre (`TyreMemory`), so a tyre change is a switch
    /// rather than a mixture.
    learner: TyreMemory,
    /// The output is released (paused, a menu, AI driving, master off…): the
    /// trace skips such ticks, so a driver who pauses before pressing Export
    /// still gets the driving rather than a ring full of zeros.
    released: bool,
    /// Grip compensation's full-strength multiplier, DRY_GRIP ÷ the tyre's grip,
    /// smoothed over GRIP_RATIO_TAU and bounded — tracked every tick whether or
    /// not compensation is on, so switching it on mid-stint starts from the
    /// right value. The Grip Compensation setting blends between 1 and this.
    grip_ratio: f32,
    /// The tyre the ratio was last following: a change of tyre is a step.
    grip_tyre: u8,
}

/// Grip compensation: how slowly the multiplier follows the learned grip, and
/// the band it is held in.
///
/// 15 s because the grip reading wanders by section — load sensitivity puts it
/// a few percent lower after fast, heavily loaded corners (1.30-1.38 within one
/// wet stint) — and the weight must not drift with it; real changes of
/// conditions take minutes. A change of TYRE is the exception and jumps at once
/// (see `update_grip_ratio`). The floor of 1 means it only ever gives weight
/// back: a slick reading a little above DRY_GRIP is not made lighter. The cap
/// keeps any reading from making the wheel dangerously strong; 1.68 ÷ 1.34
/// (inters) is ~1.25.
const GRIP_RATIO_TAU: f32 = 15.0;
const GRIP_RATIO_MIN: f32 = 1.0;
const GRIP_RATIO_MAX: f32 = 1.35;

impl Engine {
    fn new() -> Engine {
        Engine {
            torque_smoother: TorqueSmoother::default(),
            smooth_friction: 0.0,
            smooth_rumble: 0.0,
            rumble_hz: 20.0,
            soft_gain: 0.0,
            clip_ema: 0.0,
            prev_steer: 0.0,
            steer_vel_lp: 0.0,
            lat_force_lp: 0.0,
            prev_session_type: 0,
            prev_lap_dist: 0.0,
            prev_streak: 0,
            last_drop_ms: 0,
            tt_hold_until_ms: 0,
            tt_check_ms: 0,
            tt_pending: false,
            soft_rumble: SoftRumble::default(),
            test_osc: Osc::default(),
            prev_sideslip: 0.0,
            slip_rate_lp: 0.0,
            prev_tyre_model: TyreModel::Classic,
            out_base: 0.0,
            out_fx: 0.0,
            road: RoadEvents::default(),
            effects_env: 0.0,
            marker: BrakeMarker::default(),
            marks: Arc::new(Vec::new()),
            learner: TyreMemory::new(),
            released: true,
            grip_ratio: 1.0,
            grip_tyre: 0,
        }
    }

    /// Follow the learned grip for grip compensation (see `grip_ratio`).
    fn update_grip_ratio(&mut self, dt: f32) {
        let grip = self.learner.comp_grip();
        let target = if grip > 0.5 { clampf(DRY_GRIP / grip, GRIP_RATIO_MIN, GRIP_RATIO_MAX) } else { 1.0 };
        // A different tyre is a different grip, known at once (its learned
        // memory, or its assumed grip) — and it changes in the pits, not
        // mid-corner. Gliding there instead left the wheel ~20% heavy for the
        // first 10 s on slicks after a wet session (replayed from real logs).
        if self.learner.tyre() != self.grip_tyre {
            self.grip_tyre = self.learner.tyre();
            self.grip_ratio = target;
            return;
        }
        self.grip_ratio += ema_alpha(dt, GRIP_RATIO_TAU) * (target - self.grip_ratio);
    }

    /// The multiplier grip compensation applies at the current setting.
    fn grip_gain(&self, c: &FfbSettings) -> f32 {
        1.0 + clampf(c.grip_compensation, 0.0, 1.0) * (self.grip_ratio - 1.0)
    }

    /// The aligning model's collapse angle for each front tyre (deg), FL FR:
    /// the setting; in Auto the learned angle as far as it is believed, the
    /// setting otherwise; in Per Tyre the learned angle for the load that tyre
    /// carries in `t`, Auto's where that load hasn't been learned.
    fn collapse_degs(&self, c: &FfbSettings, t: &FfbTelemetry) -> [f32; 2] {
        match c.trail_collapse_mode {
            CollapseMode::Fixed => [c.trail_collapse_deg; 2],
            CollapseMode::Auto => [self.learner.collapse_deg(c.trail_collapse_deg); 2],
            CollapseMode::PerTyre => t.front_vert_forces.map(|fz| self.learner.collapse_deg_at(c.trail_collapse_deg, fz)),
        }
    }

    /// Each front tyre's full-slide angle (deg, FL FR) as the Limit Cue, the
    /// tyre-limit scrub and the front-limit gauge measure against it: always the
    /// learned angle for the load that tyre carries, whatever the trail's
    /// Collapse Angle mode — the limit is the tyre's, not a setting's. Where
    /// nothing is learned yet it is the setting (× 1.5 on a wet-weather tyre).
    fn limit_degs(&self, c: &FfbSettings, t: &FfbTelemetry) -> [f32; 2] {
        t.front_vert_forces.map(|fz| self.learner.collapse_deg_at(c.trail_collapse_deg, fz))
    }

    /// Feed the lap coaching's front-limit channel (`Snapshot.frontLimit`) from
    /// one raw game frame, like the learner — and only once the learner believes
    /// its fit: an unsure curve's limit is the slider's guess, which a recorded
    /// lap would then carry as if it were measured. Below the learner's 50 km/h
    /// floor the tyres read as unloaded.
    fn note_front_limit(&self, c: &FfbSettings, t: &FfbTelemetry, stats: &AppStats) {
        if self.learner.confidence() < 0.5 {
            return;
        }
        let limit = if t.speed_kmh >= 50.0 { effects::front_limit(t, self.limit_degs(c, t)) } else { 0.0 };
        stats.note_front_limit(limit);
    }

    /// The rumble level and pitch the gauges should show. With the software
    /// renderer the device sine is silent by design, so its numbers would say
    /// "no rumble" while the wheel is vibrating.
    fn rumble_gauge(&self, sig: &FfbSignals, c: &FfbSettings) -> (f32, f32) {
        if c.rumble_renderer == RumbleRenderer::Software {
            (self.soft_rumble.level() * self.soft_gain, self.soft_rumble.dominant_hz())
        } else {
            (sig.rumble, sig.rumble_hz)
        }
    }

    /// Reset the Auto-Max-Force peak tracker. Clearing the lateral-force LP
    /// alongside the atomic matters: compute() re-publishes any peak above the
    /// stored one, so a stale LP value would instantly undo the reset.
    fn reset_peak(&mut self, stats: &AppStats) {
        self.lat_force_lp = 0.0;
        stats.set_peak_lat_force(0.0);
    }

    /// Zero the output state and re-arm the ramps — the safety release inside
    /// `compute`. Deliberately leaves the run-state flags alone: `compute` has
    /// JUST written `tt_holding` / `ai_run_up_held` to say WHY it is releasing,
    /// and clearing them here (as this used to, via `release`) wiped that answer
    /// on the same tick, so the FFB tab's lamp could never show "holding at the
    /// line" or a placed-car run-up — it read "driving" with no force.
    fn release_output(&mut self, stats: &AppStats, s: &FfbTelemetry) {
        self.torque_smoother.seed(0.0);
        self.smooth_friction = 0.0;
        self.smooth_rumble = 0.0;
        self.soft_gain = 0.0;
        self.clip_ema = 0.0;
        self.prev_steer = s.steer;
        self.steer_vel_lp = 0.0;
        self.lat_force_lp = 0.0;
        self.released = true;
        // The software rumble and the slide kick hold state of their own; a
        // released wheel must not resume mid-vibration or from a stale rate.
        self.soft_rumble.reset();
        self.test_osc.reset();
        self.prev_sideslip = s.sideslip;
        self.slip_rate_lp = 0.0;
        self.out_base = 0.0;
        self.out_fx = 0.0;
        // Pulses mid-ring, a remembered gear: none of it may survive a release,
        // or the first tick back could fire a shift from before the pause.
        self.road.reset();
        self.effects_env = 0.0;
        self.marker.reset();
        stats.set_clip_level(0.0);
    }

    /// Release from OUTSIDE `compute` (master off, no device): zero the output
    /// and clear the run-state flags too.
    fn release(&mut self, stats: &AppStats, s: &FfbTelemetry) {
        self.release_output(stats, s);
        // The run-state flags are only ever SET inside compute(), which doesn't
        // run on this path — so without clearing them here they latch. Closing
        // the device (or flipping the master off) during an out-lap the car had
        // been placed into pinned the FFB tab's lamp to "AI driving" for the
        // rest of the process, hiding every real state afterwards.
        stats.ai_run_up_held.store(false, Ordering::Relaxed);
        stats.tt_holding.store(false, Ordering::Relaxed);
    }

    fn output(&mut self, s: &FfbTelemetry, c: &FfbSettings, stats: &AppStats,
              now: i64, dt: f32, motion_ready: bool) -> FfbSignals {
        if !motion_ready && c.test_force == 0.0 && c.test_rumble == 0.0 {
            self.update_grip_ratio(dt);
            self.release(stats, s);
            return FfbSignals::default();
        }
        self.compute(s, c, stats, now, dt)
    }

    fn compute(
        &mut self,
        s: &FfbTelemetry,
        c: &FfbSettings,
        stats: &AppStats,
        now: i64,
        dt: f32,
    ) -> FfbSignals {
        // Switching tyre model changes what Full-Scale Force divides (summed
        // lateral force, or lateral force × trail), so the peak Auto-Set would
        // use stops describing the force being scaled.
        if c.tyre_model != self.prev_tyre_model {
            self.prev_tyre_model = c.tyre_model;
            self.reset_peak(stats);
        }
        let software = c.rumble_renderer == RumbleRenderer::Software;
        self.update_grip_ratio(dt);

        // Diagnostic: steady test force bypasses all physics. The steering
        // state is still advanced so the first real tick after the test doesn't
        // see a minutes-old rate and spike the braking damper.
        // The max-output safety cap applies to a test force too. Bypassing the
        // PHYSICS is the point of the diagnostic; bypassing the number the
        // driver set to protect themselves is not — on a strong base, "Max
        // Output 10%" has to mean 10% even here.
        let test_cap = clampf(c.max_output, 0.0, 1.0);
        // Both test paths return before the safety block that maintains these,
        // so clear them here or they latch exactly as they do on release().
        // Neither "AI driving" nor "holding at the line" is true of a bench test.
        if c.test_force.abs() > 0.001 || c.test_rumble > 0.001 {
            stats.ai_run_up_held.store(false, Ordering::Relaxed);
            stats.tt_holding.store(false, Ordering::Relaxed);
            // A bench test is output the wheel really receives; trace it.
            self.released = false;
        }
        if c.test_force.abs() > 0.001 {
            let t = clampf(c.test_force, -test_cap, test_cap);
            // The WHOLE smoother is seeded, not just its first pole. Leaving
            // the second pole (the one the output reads) stale meant the first
            // real tick after the test button was released stepped from the test
            // value toward whatever was loaded when the test began — from a held
            // -0.8 to a +0.25 test force, that lands at -0.21 in ONE tick: a 0.46
            // full-scale reversal with soft_gain already at 1.0.
            self.torque_smoother.seed(t);
            self.smooth_friction = 0.0;
            self.smooth_rumble = 0.0;
            self.soft_rumble.reset();
            self.prev_steer = s.steer;
            self.prev_sideslip = s.sideslip;
            self.out_base = t;
            self.out_fx = 0.0;
            return FfbSignals {
                torque: t,
                friction: 0.0,
                rumble: 0.0,
                rumble_hz: self.rumble_hz,
                damper_sat: test_cap,
                coulomb: 0.0,
            };
        }
        if c.test_rumble > 0.001 {
            let r = clampf(c.test_rumble, 0.0, test_cap);
            self.torque_smoother.seed(0.0);
            self.smooth_friction = 0.0;
            self.soft_rumble.reset();
            self.prev_steer = s.steer;
            self.prev_sideslip = s.sideslip;
            self.out_base = 0.0;
            if software {
                // Test whichever renderer is selected — testing the device sine
                // while driving on the software one would prove nothing.
                let hz = c.lockup_hz.min(effects::MAX_PITCH_FRAC / dt.max(1e-4));
                let v = clampf(r * self.test_osc.sine(hz, dt), -test_cap, test_cap);
                self.smooth_rumble = 0.0;
                self.out_fx = v;
                return FfbSignals {
                    torque: v,
                    friction: 0.0,
                    rumble: 0.0,
                    rumble_hz: c.lockup_hz,
                    damper_sat: test_cap,
                    coulomb: 0.0,
                };
            }
            self.smooth_rumble = r;
            self.out_fx = 0.0;
            return FfbSignals {
                torque: 0.0,
                friction: 0.0,
                rumble: r,
                rumble_hz: c.lockup_hz,
                damper_sat: test_cap,
                coulomb: 0.0,
            };
        }

        // ── SAFETY: release unless the car is actively being driven ──
        {
            let streak = stats.frame_streak_start_ms.load(Ordering::Relaxed);
            let frozen = frames_frozen(stats, now);
            let rearming = now - streak < FFB_REARM_MS;
            let paused = stats.game_paused.load(Ordering::Relaxed);

            // Flying-lap run-up: hold, then release approaching the S/F line.
            let ai_run_up_raw = stats.ai_run_up.load(Ordering::Relaxed);
            let mut ai_run_up_held = ai_run_up_raw;
            if ai_run_up_raw {
                let ld = stats.get_lap_distance();
                let tl = stats.track_length_m.load(Ordering::Relaxed) as f32;
                let dist_to_line = if ld < 0.0 {
                    -ld
                } else if tl > 1.0 {
                    tl - ld
                } else {
                    1e9
                };
                ai_run_up_held = dist_to_line > c.run_up_release_m;
            }
            stats.ai_run_up_held.store(ai_run_up_held, Ordering::Relaxed);

            let ai_driving = stats.ai_in_control.load(Ordering::Relaxed)
                || ai_run_up_held
                || stats.ai_controls_car.load(Ordering::Relaxed);

            // AI start hold (Time Trial / one-shot & hot-lap qualifying).
            let sess = stats.session_type.load(Ordering::Relaxed);
            let ai_start_mode = session_has_ai_lap_start(sess);
            let entered_mode = ai_start_mode && !session_has_ai_lap_start(self.prev_session_type);
            self.prev_session_type = sess;

            let lap_dist = stats.get_lap_distance();
            let dropped = lap_dist < self.prev_lap_dist - 100.0;
            self.prev_lap_dist = lap_dist;
            let rearmed = streak != self.prev_streak;
            self.prev_streak = streak;
            if dropped {
                self.last_drop_ms = now;
            }

            let mut tt_hold = false;
            if ai_start_mode && c.tt_start_hold_sec > 0.01 {
                if rearmed || entered_mode {
                    self.tt_hold_until_ms = now + (c.tt_start_hold_sec * 1000.0) as i64;
                    self.tt_check_ms = now + 2500;
                    self.tt_pending = true;
                }
                if self.tt_pending && now >= self.tt_check_ms {
                    self.tt_pending = false;
                    let recent_reset = (now - self.last_drop_ms) < 2700;
                    if !recent_reset && lap_dist > 250.0 {
                        self.tt_hold_until_ms = 0;
                    }
                }
                tt_hold = now < self.tt_hold_until_ms;
            }
            stats.tt_holding.store(tt_hold, Ordering::Relaxed);

            if frozen || rearming || paused || ai_driving || tt_hold {
                self.release_output(stats, s);
                return FfbSignals {
                    torque: 0.0,
                    friction: 0.0,
                    rumble: 0.0,
                    rumble_hz: self.rumble_hz,
                    damper_sat: 0.0,
                    coulomb: 0.0,
                };
            }
        }

        self.released = false;

        // ── 0. The force that fills the wheel ──
        // Classic: the summed front lateral force. Aligning: each front tyre's
        // lateral force times the trail its slip angle has left (brush model),
        // so the wheel lightens progressively from the first degree of slip
        // rather than at a threshold. At small slip the trail is whole and the
        // two agree, so Full-Scale Force and Auto-Set mean the same thing in both.
        let aligning = c.tyre_model == TyreModel::Aligning;
        // ── 0a. The Limit Cue (optional) ──
        // Each front tyre's force eases down as its slip passes the angle where
        // its own learned curve has its peak grip, so the wheel goes lighter AT
        // the limit, wherever the conditions and the load put it. Measured on
        // real logs, the trail alone can't do that (see `effects::limit_drop`).
        // `front_force_raw` is the force without it: the Auto-Max-Force peak
        // reads that, so Full-Scale Force means the same with the cue on or off
        // (like Classic's understeer drop, applied after the tracker). With the
        // cue off both are the original force, bit for bit.
        let (front_force_raw, front_force) = if c.limit_cue_on {
            let trails = if aligning {
                front_trails(s, self.collapse_degs(c, s), c.full_slide_weight)
            } else {
                [1.0; 2]
            };
            let degs = self.limit_degs(c, s);
            // Faded in with speed: the learner never sees a sample below 50 km/h,
            // so the limit it reports there is an extrapolation.
            let depth = c.limit_cue_depth * effects::smoothstep(40.0, 60.0, s.speed_kmh);
            let (mut raw, mut cued) = (0.0f32, 0.0f32);
            for i in 0..2 {
                let f = s.front_lat_forces[i] * trails[i];
                raw += f;
                cued += f * effects::limit_drop(effects::limit_ratio(s.front_slip_angles[i], degs[i]), c.limit_cue_onset, depth);
            }
            (raw, cued)
        } else {
            let f = if aligning {
                let [tl, tr] = front_trails(s, self.collapse_degs(c, s), c.full_slide_weight);
                s.front_lat_forces[0] * tl + s.front_lat_forces[1] * tr
            } else {
                s.front_lat_force
            };
            (f, f)
        };

        // ── 0b. Grip compensation (optional) ──
        // Low grip (rain, inters, a damp line) cuts the tyres' forces, and with
        // them the wheel's weight — measured ~25% in the wet, of which the grip
        // is ~2/3 and slower corners (less load) the rest. This gives back the
        // grip part, by the learned grip of the tyre fitted against DRY_GRIP, so
        // the wheel still goes a little lighter in low grip, just not as far.
        // Before the peak tracker, so Auto-Set measures the force as the wheel
        // gets it. Off (0), the force is untouched.
        let (front_force_raw, front_force) = if c.grip_compensation > 1e-4 {
            let g = self.grip_gain(c);
            (front_force_raw * g, front_force * g)
        } else {
            (front_force_raw, front_force)
        };

        // ── Auto Max Force: peak sustained front force (~100 ms LP) ──
        {
            // Same exact EMA form as every other filter here: the old
            // `dt / (tau + dt)` was first-order only, so the 100 ms attack —
            // and with it the peak the panel reports — moved with the output
            // rate the loop free-runs at.
            let a_f = ema_alpha(dt, 0.10);
            self.lat_force_lp += a_f * (front_force_raw.abs() - self.lat_force_lp);
            if self.lat_force_lp > stats.get_peak_lat_force() {
                stats.set_peak_lat_force(self.lat_force_lp);
            }
        }

        let speed = s.speed_kmh;
        let speed_factor = clampf((speed - c.min_speed_kmh) / 20.0, 0.0, 1.0);

        // ── 1. Base torque: front tyre lateral force ──
        let max_force_n = if c.max_force_n > 1.0 { c.max_force_n } else { 1.0 };
        let mut base_torque = clampf(front_force / max_force_n, -1.0, 1.0);
        if c.invert_force {
            base_torque = -base_torque;
        }

        // ── 2. Slip angles → grip-loss signals ──
        let (front_norm, _, understeer, oversteer) = grip_cues(s);

        let mut torque = base_torque;

        // Steps 2b and 3 are the Classic model's stand-ins for a collapsing
        // trail. The aligning model IS the trail, so it skips both rather than
        // lightening the wheel twice.
        if !aligning {
            // ── 2b. Peak load-up emphasis (optional) ──
            if c.peak_emphasis > 1e-4 {
                let bump = clampf(1.0 - (front_norm - 0.75).abs() / 0.55, 0.0, 1.0);
                torque *= 1.0 + c.peak_emphasis * 0.30 * bump;
            }

            // ── 3. Extra understeer lightening ──
            const US_DEADZONE: f32 = 0.65;
            const US_AUTHORITY: f32 = 0.6;
            let us_past = clampf((understeer - US_DEADZONE) / (1.0 - US_DEADZONE), 0.0, 1.0);
            let us_reduction = us_past * us_past * c.understeer_strength * c.grip_loss_strength * US_AUTHORITY;
            torque *= clampf(1.0 - us_reduction, 0.0, 1.0);
        }

        // ── 4. Oversteer counter-steer cue from sideslip ──
        let sideslip_scale = 12.0 * (PI / 180.0);
        let mut slip_cue = clampf(s.sideslip / sideslip_scale, -1.0, 1.0);
        if c.invert_force {
            slip_cue = -slip_cue;
        }
        torque += slip_cue * oversteer * c.oversteer_strength * 0.5;

        // ── 4b. Slide-onset kick (optional) ──
        // The oversteer cue above scales with how FAR the car is sideways, so it
        // builds once the slide has developed. This one scales with how FAST the
        // sideslip is growing, so it arrives as the rear starts to go. Its rate
        // is tracked every tick, like the steering rate in 7b, so the first tick
        // of a slide never reads a stale value.
        let raw_slip_rate = (s.sideslip - self.prev_sideslip) / if dt > 1e-4 { dt } else { 1e-4 };
        self.slip_rate_lp += ema_alpha(dt, SLIDE_RATE_TAU) * (raw_slip_rate - self.slip_rate_lp);
        self.prev_sideslip = s.sideslip;
        if c.slide_kick > 1e-4 {
            let dir = signf(s.sideslip);
            // Only while the slide is GROWING: a rate with the sideslip's own
            // sign. Catching it (sideslip shrinking) gets no kick at all.
            let growing = (self.slip_rate_lp * dir).max(0.0);
            // Only when it is the rear that is going (the oversteer cue), and
            // above 40 km/h, where sideslip is not dominated by low-speed noise.
            let gate = clampf((oversteer - 0.1) / 0.4, 0.0, 1.0) * clampf((speed - 40.0) / 20.0, 0.0, 1.0);
            let mut kick = dir * clampf(growing / SLIDE_RATE_FULL, 0.0, 1.0) * gate * SLIDE_KICK_MAX * c.slide_kick;
            // The same sign convention as the oversteer cue, including Invert.
            if c.invert_force {
                kick = -kick;
            }
            torque += kick;
        }

        // ── 5. Damping ──
        // The DirectInput damper, rendered by the base from its own velocity
        // estimate. The app adds none unless a steering-column effect asks for it:
        // a driver who wants plain damping has the base's own Damper setting. The
        // always-on curve this used to apply (and the Damper slider that scaled
        // it) were removed 2026-12-08 — that curve ROSE with slip, which is
        // backwards, since a sliding tyre resists the wheel less. Speed Damping is
        // the replacement: it firms up with road speed, for stability on the
        // straights, and eases off as the fronts slide.
        let mut friction = if c.speed_damping_on {
            c.speed_damping_strength
                * (0.10 + 0.30 * effects::smoothstep(20.0, 200.0, speed))
                * (1.0 - 0.6 * front_norm)
        } else {
            0.0
        };

        // ── 6/7. Rumble: lockup + rear lockup + wheelspin + front-scrub ──
        // Each cue reads the WORSE wheel of its axle. The parser used to average
        // the pair, which halved the usual kind of lockup — the unloaded inside
        // front — before it ever got here (−0.20 and −0.02 read as −0.11).
        let mut rumble = 0.0f32;
        const LOCKUP_DEADZONE: f32 = 0.06;
        const LOCKUP_RANGE: f32 = 0.30;
        let [sr_rl, sr_rr, sr_fl, sr_fr] = s.slip_ratios;
        let lockup = clampf((-sr_fl.min(sr_fr) - LOCKUP_DEADZONE) / LOCKUP_RANGE, 0.0, 1.0)
            * clampf(s.brake * 2.0, 0.0, 1.0);
        // A locked REAR wheel: under braking, or off the throttle — a downshift
        // with too much engine braking locks the rears with the brake untouched.
        let rear_lock_gate = clampf((s.brake * 2.0).max(1.0 - s.throttle * 5.0), 0.0, 1.0);
        let rear_lock = clampf((-sr_rl.min(sr_rr) - LOCKUP_DEADZONE) / LOCKUP_RANGE, 0.0, 1.0)
            * rear_lock_gate;
        const SPIN_DEADZONE: f32 = 0.10;
        const SPIN_RANGE: f32 = 0.50;
        let spin = clampf((sr_rl.max(sr_rr) - SPIN_DEADZONE) / SPIN_RANGE, 0.0, 1.0)
            * clampf(s.throttle * 2.0, 0.0, 1.0);
        const SCRUB_DEADZONE: f32 = 0.65;
        let scrub = match c.scrub_trigger {
            ScrubTrigger::Fixed => {
                clampf((front_norm - SCRUB_DEADZONE) / (1.0 - SCRUB_DEADZONE), 0.0, 1.0)
                    * clampf((speed - 40.0) / 30.0, 0.0, 1.0)
                    * clampf((s.lateral_g.abs() - 0.6) / 0.9, 0.0, 1.0)
            }
            // From the tyres' own peak-grip angle, weighted by load. No g gate:
            // the ratio already knows how hard the tyre is working, and slow wet
            // corners sit at the limit with little lateral g.
            ScrubTrigger::Limit => {
                clampf((effects::front_limit(s, self.limit_degs(c, s)) - 1.0) / effects::LIMIT_SPAN, 0.0, 1.0)
                    * clampf((speed - 40.0) / 30.0, 0.0, 1.0)
            }
        };

        // Each cue's toggle zeroes its strength; a cue that is on keeps its
        // strength exactly, so the defaults (all on) change nothing.
        let on = |enabled: bool, strength: f32| if enabled { strength } else { 0.0 };
        let lockup_amt = lockup * on(c.lockup_on, c.lockup_strength);
        let rear_amt = rear_lock * on(c.rear_lockup_on, c.rear_lockup_strength);
        let spin_amt = spin * on(c.wheelspin_on, c.wheelspin_strength);
        let scrub_amt = scrub * on(c.scrub_on, c.scrub_strength);
        rumble = clampf(rumble + lockup_amt + rear_amt + spin_amt + scrub_amt, 0.0, 1.0);

        const SEVERITY_RAMP: f32 = 0.30;
        let lockup_hz = c.lockup_hz * (1.0 + SEVERITY_RAMP * lockup);
        let rear_hz = c.rear_lockup_hz * (1.0 + SEVERITY_RAMP * rear_lock);
        let spin_hz = c.wheelspin_hz * (1.0 + SEVERITY_RAMP * spin);
        let scrub_hz = c.scrub_hz * (1.0 + SEVERITY_RAMP * scrub);
        let mut target_hz = self.rumble_hz;
        if lockup_amt + rear_amt + spin_amt + scrub_amt > 1e-4 {
            // The device sine plays one pitch, so it gets the weighted average.
            // The software renderer voices each cue at its own pitch instead.
            target_hz = (lockup_amt * lockup_hz + rear_amt * rear_hz + spin_amt * spin_hz + scrub_amt * scrub_hz)
                / (lockup_amt + rear_amt + spin_amt + scrub_amt);
        }
        let mut cue_amps = [0.0f32; CUES];
        cue_amps[CUE_LOCKUP] = lockup_amt;
        cue_amps[CUE_REAR_LOCK] = rear_amt;
        cue_amps[CUE_SPIN] = spin_amt;
        cue_amps[CUE_SCRUB] = scrub_amt;
        let mut cue_hz = [0.0f32; CUES];
        cue_hz[CUE_LOCKUP] = lockup_hz;
        cue_hz[CUE_REAR_LOCK] = rear_hz;
        cue_hz[CUE_SPIN] = spin_hz;
        cue_hz[CUE_SCRUB] = scrub_hz;

        // ── 7b. Braking weight (software damper on the constant-force channel) ──
        // The steering-rate low-pass advances EVERY tick, not only while
        // braking. Held across the gap between braking zones (often a minute or
        // more) it kept its last pre-corner value, so the first braking tick
        // injected a one-tick torque step from a stale rate before the filter
        // re-converged. `prev_steer` is tracked unconditionally for the same
        // reason. The damper itself still only applies under braking.
        let raw_steer_vel = (s.steer - self.prev_steer) / if dt > 1e-4 { dt } else { 1e-4 };
        self.steer_vel_lp += ema_alpha(dt, 0.03) * (raw_steer_vel - self.steer_vel_lp);
        self.prev_steer = s.steer;
        let brake_load = clampf(s.front_lon_force.abs() / 18000.0, 0.0, 1.0)
            * clampf(s.brake * 1.5, 0.0, 1.0);
        let brake_weight = c.braking_strength * brake_load;
        if c.brake_damper_on {
            // Rendered by the base: it measures the wheel's speed itself, at its
            // own rate, so there is no reconstruction lag behind the driver's
            // hands and no direction for this side to get wrong.
            friction += brake_weight * BRAKE_DAMPER_GAIN;
        } else if brake_weight > 1e-4 {
            let damper = -clampf(self.steer_vel_lp, -6.0, 6.0) * 0.06;
            let bw = clampf(damper * brake_weight, -0.30, 0.30);
            let dir = (if c.invert_force { -1.0 } else { 1.0 }) * (if c.braking_invert { -1.0 } else { 1.0 });
            torque += dir * bw;
        }

        // ── 8. Overall scale + speed fade ──
        let scale = c.overall_strength * speed_factor;
        let torque_pre = torque * scale;
        // With Soft Clip on, this clamp only keeps the filters bounded: a peak has
        // to reach the final stage intact to be eased in there, rather than be
        // flattened here first. Off, it is the original ±1 clamp.
        let lim = if c.soft_clip > 1e-4 { 2.0 } else { 1.0 };
        torque = clampf(torque_pre, -lim, lim);
        friction = clampf(friction * scale, 0.0, 1.0);
        rumble = clampf(rumble * scale, 0.0, 1.0);
        for amp in cue_amps.iter_mut() {
            *amp = clampf(*amp * scale, 0.0, 1.0);
        }

        // ── 9. Time-based smoothing / interpolation ──
        // Torque gets a SECOND-ORDER smoother (`TorqueSmoother`): two cascaded
        // poles of tau/2 (critically damped, no overshoot) or a Bessel, both with
        // a single tau pole's low-frequency lag but a second-order rolloff — the
        // game's high-frequency force grain is buried far better for the same
        // perceived lag. Friction and rumble keep ONE pole each: friction at the
        // full tau (a slower, heavier channel), rumble at tau/2 so tyre vibration
        // stays crisp.
        let tau = c.smoothing * 0.08;
        let a_half = ema_alpha(dt, tau * 0.5);
        let a = ema_alpha(dt, tau);
        let smoothed = self.torque_smoother.step(torque, tau, dt, c.smoother_shape);
        self.smooth_friction += a * (friction - self.smooth_friction);
        // The device sine stays silent while the software renderer has the rumble.
        let device_rumble = if software { 0.0 } else { rumble };
        self.smooth_rumble += a_half * (device_rumble - self.smooth_rumble);
        self.rumble_hz += a_half * (target_hz - self.rumble_hz);

        // ── 10. Min-force deadzone removal ──
        // Continuous through zero now — see `effects::min_force_lift`.
        let out_torque = effects::min_force_lift(smoothed, c.min_force);

        // ── 10b. Final mix ──
        // High-frequency content is added HERE, after the smoother, which exists
        // to strip grain and would strip a deliberate 40 Hz vibration just the
        // same.
        let rumble_fx = if software { self.soft_rumble.render(cue_amps, cue_hz, a_half, dt) } else { 0.0 };
        // Road & kerb and event effects: built at the output rate from their own
        // envelopes, scaled by Overall Strength but NOT by the speed fade — each
        // has its own speed gating. With
        // every toggle off they are not run at all (and hold no state).
        let road_on = RoadEvents::any_on(c);
        let mut road_fx = if road_on {
            self.road.step(s, c, dt) * c.overall_strength
        } else {
            self.road.reset();
            0.0
        };
        // The brake-marker tick, off the game's lap distance (not the
        // reconstruction: a mark is a place, and the Lap Data packet says where).
        if c.brake_tick_on {
            let lap_dist = stats.get_lap_distance();
            let track_len = stats.track_length_m.load(Ordering::Relaxed) as f32;
            let in_pit = stats.pit_status.load(Ordering::Relaxed) != 0;
            road_fx += self.marker.step(c, lap_dist, track_len, in_pit, &self.marks, dt) * c.overall_strength;
        } else {
            self.marker.reset();
        }
        self.effects_env += ema_alpha(dt, 0.05) * (road_fx.abs() - self.effects_env);
        let any_fx = software || road_on || c.brake_tick_on;
        let fx = rumble_fx + road_fx;
        let mixed_in = if any_fx { out_torque + fx } else { out_torque };
        let mixed = effects::soft_clip(mixed_in, c.soft_clip);

        // Clipping EMA (~0.4 s time constant). Time-based, not a fixed per-call
        // step: the loop free-runs at `ffb_update_hz`, so a constant per-call add
        // would make the meter react faster the higher the output rate. With the
        // software rumble on, the sum it adds to the base counts too.
        let clipping = torque_pre.abs() > 0.999 || (any_fx && mixed_in.abs() > 0.999);
        self.clip_ema +=
            ema_alpha(dt, 0.40) * ((if clipping { 1.0 } else { 0.0 }) - self.clip_ema);
        stats.set_clip_level(self.clip_ema);

        // ── 11. Soft-start ramp ──
        let ramp = if c.soft_start_sec > 1e-3 { dt / c.soft_start_sec } else { 1.0 };
        self.soft_gain = clampf(self.soft_gain + ramp, 0.0, 1.0);

        // ── 12. Max-output safety cap — on the SUM, vibration included ──
        let cap = clampf(c.max_output, 0.0, 1.0);
        let g = self.soft_gain;
        self.out_base = out_torque * g;
        self.out_fx = fx * g;

        // ── 13. Steering column: low-speed weight ──
        // Tyre scrub resists the wheel hardest when the car is barely moving —
        // exactly where the speed fade leaves the wheel limp. Rendered by the
        // base's FRICTION effect (Coulomb: it resists turning the same at any
        // wheel speed, so it reads as weight, not syrup), from the base's own
        // encoder, so it has no lag. Not faded by `speed_factor` — the low-speed
        // end is the point — but released with everything else.
        let coulomb = if c.low_speed_on {
            c.low_speed_strength * LOW_SPEED_WEIGHT * (1.0 - effects::smoothstep(5.0, 60.0, speed)) * c.overall_strength
        } else {
            0.0
        };

        FfbSignals {
            torque: clampf(mixed * g, -cap, cap),
            friction: clampf(self.smooth_friction * g, 0.0, cap),
            rumble: clampf(self.smooth_rumble * g, 0.0, cap),
            rumble_hz: self.rumble_hz,
            damper_sat: cap,
            coulomb: clampf(coulomb * g, 0.0, cap),
        }
    }
}


/// The FFB thread. Owns the wheel + SDL, processes device commands, and runs the
/// fixed-rate real-time output loop.
pub fn ffb_thread(
    handle: Arc<FfbHandle>,
    shared: Arc<SharedTelemetry>,
    cmd_rx: Receiver<FfbCommand>,
) {
    let mut wheel = WheelOutput::new();
    if !wheel.init() {
        push_status(&handle, &wheel, format!("SDL init failed: {}", wheel.last_error()));
    } else {
        push_status(&handle, &wheel, String::new());
    }

    let mut engine = Engine::new();
    let stats = &shared.stats;
    let mut prev = Instant::now();
    // Records the game's ~60 Hz physics frames so the fixed-rate loop can render
    // continuously between them (see `TelemetryPredictor`).
    let mut feed = MotionFeed::default();
    let mut source = shared.ffb_frame.load().source;
    let mut was_testing = false;
    let mut seen_seq = shared.ffb_frame.load().newest().seq;
    // `None` on anything that cannot provide a high-resolution timer; the wait
    // below then keeps the original condvar behaviour.
    let timer = rt::hrtimer::HiResTimer::create();
    // Windows real-time state (TIME_CRITICAL priority + 1 ms timer resolution)
    // is global/expensive, so it's held only while a wheel is actually open —
    // not for the app's lifetime.
    let mut rt_active = false;
    // Gauges are consumed by the ~30 Hz emitter; publishing faster is wasted
    // allocation on the real-time thread.
    let mut last_gauge_pub: Option<Instant> = None;

    // Telemetry-liveness edge: the ms at which the game last looked like it was
    // sending. Frozen while it is quiet, so a resume after a long silence is
    // recognisable as the game coming up.
    let mut tele_alive_ms: i64 = 0;
    let mut last_diag: Option<(i32, i32, bool, i32)> = None;

    // Rate meters.
    let mut rate_anchor = Instant::now();
    let mut ffb_count: u64 = 0;
    let mut last_udp_count = stats.udp_packets.load(Ordering::Relaxed);
    let mut last_motion_count = stats.motion_frames.load(Ordering::Relaxed);
    // Output-tick lateness (µs), windowed to the same ~2 Hz refresh.
    let mut late_sum_us: u64 = 0;
    let mut late_max_us: u32 = 0;
    let mut late_count: u64 = 0;

    while handle.running.load(Ordering::Relaxed) {
        // 1) Drain pending device commands (they must run on this SDL thread).
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                FfbCommand::Enumerate(reply) => {
                    wheel.enumerate();
                    let _ = reply.send(wheel.devices());
                }
                FfbCommand::Open(idx, reply) => {
                    handle.test.cancel();
                    let r = wheel.open_device(idx);
                    push_status(&handle, &wheel, wheel.last_error());
                    let _ = reply.send(r);
                }
                FfbCommand::Close => {
                    handle.test.cancel();
                    wheel.release_device();
                    push_status(&handle, &wheel, String::new());
                }
                FfbCommand::ResetPeak => engine.reset_peak(stats),
                FfbCommand::RelearnSlideAngle => engine.learner.reset(),
            }
        }

        // Track the device-open lifetime with the real-time knobs.
        if wheel.is_open() != rt_active {
            rt_active = wheel.is_open();
            if rt_active {
                rt::realtime_begin();
            } else {
                rt::realtime_end();
            }
        }

        // 2) Compute + send. `load_full` rather than a `load()` guard: the
        // guard would be held across the rest of this iteration — including the
        // idle wait (IDLE_TICK) with no wheel open — occupying a fast debt slot and
        // pushing every concurrent settings write onto arc-swap's slower path.
        let settings = handle.settings.load_full();
        engine.marks = handle.marks.load_full();
        let hz = {
            // Clamped, not reset: set_ffb_settings sanitizes now, but a rate below
            // the floor used to jump to the 200 Hz DEFAULT rather than the 30 Hz
            // floor — the opposite end of the range from what was asked for.
            settings.ffb_update_hz.clamp(FFB_MIN_HZ, FFB_MAX_HZ)
        };
        let interval = Duration::from_nanos((1_000_000_000i64 / hz as i64) as u64);
        let t0 = Instant::now();
        let mut dt = t0.duration_since(prev).as_secs_f32();
        prev = t0;
        if dt <= 0.0 || dt > 0.25 {
            dt = 1.0 / hz as f32;
        }

        let enabled = handle.enabled.load(Ordering::Relaxed);
        // Each new Motion Ex frame is a fresh physics sample: record it, then
        // drive the wheel with the reconstructed input rather than the held one.
        // A frame carries its own sequence number (publish_ffb_frame), so one
        // load says both what the frames are and which are new — a duplicate
        // knot can't happen. Every unseen frame is taken, not just the newest:
        // with no wheel open this loop ticks slower than the game sends, and the
        // tyre learner and the tyre log are meant to see every frame.
        let frames = shared.ffb_frame.load();
        if source != frames.source {
            source = frames.source;
            feed = MotionFeed::default();
        }
        for frame in frames.since(seen_seq) {
            seen_seq = frame.seq;
            // The tyre learner takes the raw frame, not a reconstruction: one
            // sample per physics step, weighted by how long that step was. A
            // paused game repeats one frame, which would teach it that one point
            // over and over.
            let w = feed.push(frame);
            if !stats.game_paused.load(Ordering::Relaxed) {
                let used = engine.learner.observe(&frame.telem, w);
                engine.note_front_limit(&settings, &frame.telem, stats);
                if let Ok(mut trace) = handle.trace.try_lock() {
                    trace.record_tyre(frame.arrival_s, frame.session_time, &frame.telem, used, &engine.learner, settings.trail_collapse_deg, engine.grip_ratio);
                    trace.note_settings(frame.arrival_s, &settings);
                }
            }
        }
        drop(frames);
        let now_s = mono_secs(t0);
        let telem = feed.at(now_s);
        let now = now_ms();
        if !enabled || !wheel.is_open() || !wheel.is_healthy() {
            handle.test.cancel();
        }
        let test = handle.test.active(now);
        let sig = if enabled && wheel.is_open() && !(was_testing && test.is_none()) {
            let mut effective = *settings;
            match test {
                Some(true) => effective.test_rumble = 0.5,
                Some(false) => effective.test_force = 0.25,
                None => {}
            }
            engine.output(&telem, &effective, stats, now, dt, feed.ready(now_s))
        } else {
            // Master off (or no device): release so the wheel goes limp. Grip
            // compensation still follows the tyres, so its gauge stays live.
            engine.update_grip_ratio(dt);
            engine.release(stats, &telem);
            FfbSignals::default()
        };
        was_testing = test.is_some();
        wheel.send(&sig);
        // Only while the wheel is being driven: a pause, a menu or the AI used to
        // fill the ring with zeros, so a trace exported after pausing held seconds
        // of driving instead of the ~45 s it can hold.
        if wheel.is_open() && !engine.released {
            if let Ok(mut trace) = handle.trace.try_lock() {
                trace.record(now_s, &telem, sig.torque, engine.out_base, engine.out_fx);
                trace.note_settings(now_s, &settings);
            }
        }
        ffb_count += 1;

        // Publish gauges at ~30 Hz (the emitter's sample rate — anything faster
        // is dropped unread). Output signals come from `sig` (zero when off / no
        // wheel — correct); the grip cues and the telemetry grid are computed
        // from live telemetry so the monitor stays live regardless of FFB state.
        if last_gauge_pub.map_or(true, |t| t.elapsed() >= Duration::from_millis(33)) {
            last_gauge_pub = Some(Instant::now());
            let (front_norm, rear_norm, understeer, oversteer) = grip_cues(&telem);
            let ai_control = stats.ai_in_control.load(Ordering::Relaxed)
                || stats.ai_run_up_held.load(Ordering::Relaxed)
                || stats.ai_controls_car.load(Ordering::Relaxed);
            let run_state: u8 = {
                let now = now_ms();
                let last_pkt = stats.last_udp_ms.load(Ordering::Relaxed);
                let frozen = frames_frozen(stats, now) || !feed.ready(now_s);
                if last_pkt == 0 {
                    0
                } else if stats.game_paused.load(Ordering::Relaxed) {
                    2
                } else if ai_control {
                    3
                } else if stats.tt_holding.load(Ordering::Relaxed) {
                    4
                } else if frozen {
                    2
                } else {
                    1
                }
            };
            let prev = handle.gauges.load();
            let (rumble, rumble_hz) = engine.rumble_gauge(&sig, &settings);
            let collapse_deg = engine.collapse_degs(&settings, &telem);
            let limit_degs = engine.limit_degs(&settings, &telem);
            let next = FfbGauges {
                torque: sig.torque,
                friction: sig.friction,
                rumble,
                rumble_hz,
                clip: stats.get_clip_level(),
                understeer,
                oversteer,
                front_slip: front_norm,
                rear_slip: rear_norm,
                // From live telemetry like the grip cues, so it reads with no wheel.
                trail: front_trail_gauge(&telem, collapse_deg, settings.full_slide_weight),
                collapse_deg,
                slide_learned_deg: engine.learner.learned_deg().unwrap_or(0.0),
                slide_conf: engine.learner.confidence(),
                tyre_grip: engine.learner.grip(),
                slide_band_deg: engine.learner.band_learned_deg().map(|d| d.unwrap_or(0.0)),
                slide_band_conf: engine.learner.band_confidence(),
                front_limit: effects::front_limit(&telem, limit_degs),
                limit_deg: limit_degs.map(|d| d * PEAK_FRAC),
                tyre: engine.learner.tyre(),
                comp_grip: engine.learner.comp_grip(),
                grip_gain: engine.grip_gain(&settings),
                effects: engine.effects_env,
                coulomb: sig.coulomb,
                surface_fl: telem.disc.surface[2],
                surface_fr: telem.disc.surface[3],
                abs: telem.disc.abs,
                tyre_damage: telem.disc.tyre_damage,
                speed: telem.speed_kmh,
                lateral_g: telem.lateral_g,
                longitudinal_g: telem.longitudinal_g,
                front_force: telem.front_lat_force.abs(),
                vert_load: telem.front_vert_force,
                sideslip_deg: telem.sideslip * 57.2958,
                front_slip_ratio: worse_wheel(telem.slip_ratios[2], telem.slip_ratios[3]),
                rear_slip_ratio: worse_wheel(telem.slip_ratios[0], telem.slip_ratios[1]),
                peak_force: stats.get_peak_lat_force(),
                throttle: telem.throttle,
                brake: telem.brake,
                steer: telem.steer,
                udp_packets: stats.udp_packets.load(Ordering::Relaxed),
                session_type: stats.session_type.load(Ordering::Relaxed),
                driver_status: stats.driver_status.load(Ordering::Relaxed),
                pit_status: stats.pit_status.load(Ordering::Relaxed),
                ai_control,
                run_state,
                udp_hz: prev.udp_hz,
                motion_hz: prev.motion_hz,
                ffb_hz: prev.ffb_hz,
                tick_late_us: prev.tick_late_us,
                tick_max_late_us: prev.tick_max_late_us,
                frame_identifier: shared.ffb_frame.load().newest().frame_identifier,
                game_clock: feed.predictor.game_clock,
            };
            // Idle values repeat exactly — skip the store so the emitter's
            // pointer check sees "nothing new" and sends no IPC at all.
            if **prev != next {
                handle.gauges.store(Arc::new(next));
            }
        }

        // Refresh rate meters ~2×/s. One `elapsed()` read for both the gate and
        // the window, so the rate divides by exactly the interval it measured.
        let rate_elapsed = rate_anchor.elapsed();
        if rate_elapsed >= Duration::from_millis(500) {
            let secs = rate_elapsed.as_secs_f32();
            let udp_now = stats.udp_packets.load(Ordering::Relaxed);
            let udp_hz = (udp_now.saturating_sub(last_udp_count)) as f32 / secs;
            let motion_now = stats.motion_frames.load(Ordering::Relaxed);
            let motion_hz = (motion_now.saturating_sub(last_motion_count)) as f32 / secs;
            let ffb_hz = ffb_count as f32 / secs;
            let tick_late_us =
                if late_count > 0 { late_sum_us as f32 / late_count as f32 } else { 0.0 };
            let tick_max_late_us = late_max_us as f32;
            let mut g = **handle.gauges.load();
            if g.udp_hz != udp_hz
                || g.motion_hz != motion_hz
                || g.ffb_hz != ffb_hz
                || g.tick_late_us != tick_late_us
                || g.tick_max_late_us != tick_max_late_us
            {
                g.udp_hz = udp_hz;
                g.motion_hz = motion_hz;
                g.ffb_hz = ffb_hz;
                g.tick_late_us = tick_late_us;
                g.tick_max_late_us = tick_max_late_us;
                handle.gauges.store(Arc::new(g));
            }
            last_udp_count = udp_now;
            last_motion_count = motion_now;
            ffb_count = 0;
            late_sum_us = 0;
            late_max_us = 0;
            late_count = 0;
            rate_anchor = Instant::now();
            // ── The game waking up is our most reliable "the wheel has just
            // been taken" signal. ──
            // No DirectInput query reports the theft dependably (some bases keep
            // reporting the effect as playing while producing nothing), but the
            // cure the driver found by hand — a full deselect/reselect — always
            // works. Telemetry arriving after a long silence is the game coming
            // up, i.e. just after the steal, so do that deselect/reselect for
            // them. The long-gap requirement is what keeps it from firing on the
            // short pauses between sessions, and `reacquire`'s own backoff stops
            // it treading on a device the driver has only just chosen.
            if wheel.is_open() {
                let now = now_ms();
                let last_pkt = stats.last_udp_ms.load(Ordering::Relaxed);
                if last_pkt != 0 && now - last_pkt < TELE_LIVE_MS {
                    if tele_alive_ms == 0 || now - tele_alive_ms > TELE_COLD_MS {
                        if wheel.reacquire("the game started sending telemetry") {
                            handle.test.cancel();
                        }
                    }
                    tele_alive_ms = now;
                }
            }

            // Liveness probe + self-repair. It has to run AFTER the frame's
            // `send`, because that update is what drives SDL's re-acquire and so
            // decides whether the probe's `Start` can land. 2 Hz is plenty: what
            // it catches happens while the game is booting, not on track.
            let health_changed = wheel.poll_health(test.is_some());
            if health_changed || !wheel.is_healthy() {
                handle.test.cancel();
            }

            // What the DEVICE says, logged only when it changes: the belief and
            // the driver's answer diverging is the whole bug, so print the
            // answer rather than the belief.
            // Only when Info is actually being logged: diag() is two DirectInput
            // status queries on this TIME_CRITICAL thread, and in a release build
            // (Warn and above) the line it feeds is never written.
            if wheel.is_open() && log::log_enabled!(log::Level::Info) {
                let d = wheel.diag();
                if last_diag != Some(d) {
                    last_diag = Some(d);
                    log::info!(
                        "[ffb] device says: constant={} sine={} trusted={} sendRc={} \
                         (we think open={} healthy={})",
                        d.0, d.1, d.2, d.3, wheel.is_open(), wheel.is_healthy(),
                    );
                }
            } else {
                last_diag = None;
            }
            // Surface a live SDL error if one appeared — or clear a stale one
            // once a recovery has taken.
            let err = wheel.last_error();
            if health_changed || handle.status.load().error != err {
                push_status(&handle, &wheel, err);
            }
        }

        if !handle.running.load(Ordering::Relaxed) {
            break;
        }

        // 3) Fixed-rate output tick. The wheel is deliberately NOT woken by
        // telemetry frames: pinning output to the game's ~60 Hz packet rate is
        // what held each force value for a whole frame — a staircase on a
        // direct-drive wheel. `compute` above reloads the latest snapshot every
        // pass, so the data is always current; this only sets the OUTPUT cadence,
        // and the filters inside `compute` now run at this rate too. With a
        // wheel open the deadline is kept by a high-resolution waitable timer
        // (falling back to the condvar) and the last `WAIT_SPIN_GUARD` is spun,
        // because no wait primitive returns exactly on a sub-millisecond
        // deadline. With no wheel open the tick drops to ~30 Hz on the condvar
        // (which is also how `stop` gets its prompt wake): slow enough to cost
        // nothing, fast enough that the FFB tab's telemetry monitor — promised to
        // stay live with no wheel — isn't a 4 Hz slideshow, and that a Rescan or
        // Open sent from the tab is picked up within a frame rather than after up
        // to a quarter of a second of a stalled command.
        if wheel.is_open() {
            let late = rt::wait_precise(t0 + interval, timer.as_ref(), &stats.wake, &handle.running);
            late_sum_us += u64::from(late);
            late_max_us = late_max_us.max(late);
            late_count += 1;
        } else {
            rt::wait_coarse(t0 + IDLE_TICK, &stats.wake, &handle.running);
        }
    }

    wheel.release_device();
    if rt_active {
        rt::realtime_end();
    }
}

fn push_status(handle: &Arc<FfbHandle>, wheel: &WheelOutput, error: String) {
    handle.status.store(Arc::new(FfbStatus {
        device_open: wheel.is_open(),
        healthy: wheel.is_healthy(),
        damper: wheel.has_damper(),
        friction: wheel.has_friction(),
        sine: wheel.has_sine(),
        device_name: wheel.device_name(),
        active_index: wheel.active_index(),
        enabled: handle.enabled.load(Ordering::Relaxed),
        error,
    }));
}


/// The safety release and the output caps — the paths that decide whether the
/// wheel is allowed to push at all. Exercised on `Engine::compute` directly with
/// a hand-set `AppStats`, so no wheel, SDL or telemetry thread is involved.
#[cfg(test)]
mod safety_tests {
    use super::{Engine, FfbSettings, FFB_REARM_MS};
    use crate::telemetry::state::{AppStats, FfbTelemetry};
    use std::sync::atomic::Ordering;

    pub(super) const NOW: i64 = 1_000_000;
    pub(super) const DT: f32 = 1.0 / 200.0;

    /// Stats for a car being actively driven: frames advancing, streak old enough
    /// to be armed, a race session (no AI lap start), nobody else in control.
    pub(super) fn driving() -> AppStats {
        let s = AppStats::default();
        s.last_frame_advance_ms.store(NOW - 5, Ordering::Relaxed);
        s.frame_streak_start_ms.store(NOW - FFB_REARM_MS - 5_000, Ordering::Relaxed);
        s.session_type.store(15, Ordering::Relaxed);
        s.driver_status.store(1, Ordering::Relaxed);
        s.track_length_m.store(5000, Ordering::Relaxed);
        s.set_lap_distance(1200.0);
        s
    }

    /// Mid-corner: a big front lateral force at speed.
    fn cornering() -> FfbTelemetry {
        FfbTelemetry { front_lat_force: 9000.0, speed_kmh: 180.0, ..Default::default() }
    }

    /// Run `ticks` of compute (5 ms apart, the physics frame advancing with
    /// them — a still frame counter IS the "frozen" condition) and return the
    /// last torque.
    fn settle(e: &mut Engine, c: &FfbSettings, stats: &AppStats, ticks: usize) -> f32 {
        let mut t = 0.0;
        for i in 0..ticks {
            let now = NOW + i as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            t = e.compute(&cornering(), c, stats, now, DT).torque;
        }
        t
    }

    /// The time `settle(.., ticks)` ended at, for the tick that follows it.
    fn after(ticks: usize) -> i64 {
        NOW + ticks as i64 * 5
    }

    #[test]
    fn a_bench_test_expires_and_cannot_be_renewed_after_a_stop() {
        let hold = super::TestHold::default();
        hold.start(1, false, NOW);
        assert_eq!(hold.active(NOW), Some(false));
        assert!(hold.renew(1, NOW + 100));
        assert_eq!(hold.active(NOW + 320), Some(false));
        assert_eq!(hold.active(NOW + 401), None);
        assert!(!hold.renew(1, NOW + 410));
        hold.start(2, true, NOW + 500);
        assert_eq!(hold.active(NOW + 501), Some(true));
        hold.cancel();
        assert!(!hold.renew(2, NOW + 510));
        assert_eq!(hold.active(NOW + 515), None);
        let c: FfbSettings = serde_json::from_str(r#"{"testForce":1,"testRumble":1}"#).unwrap();
        assert_eq!((c.test_force, c.test_rumble), (0.0, 0.0));
    }

    #[test]
    fn motion_loss_releases_even_while_other_packets_advance() {
        let mut feed = super::MotionFeed::default();
        let stats = driving();
        let mut engine = Engine::new();
        let cfg = FfbSettings::default();
        for i in 0..100 {
            let arrival_s = 1.0 + i as f64 * 0.016;
            feed.push(&crate::telemetry::state::FfbFrame { arrival_s, telem: cornering(), ..Default::default() });
            stats.last_frame_advance_ms.store(NOW, Ordering::Relaxed);
            engine.output(&feed.at(arrival_s), &cfg, &stats, NOW, DT, feed.ready(arrival_s));
        }
        assert!(!engine.released);
        assert!(feed.ready(2.65)); // tolerate short jitter
        let out = engine.output(&feed.at(3.0), &cfg, &stats, NOW, DT, feed.ready(3.0));
        assert_eq!((out.torque, out.friction, out.rumble), (0.0, 0.0, 0.0));
        assert!(engine.released);
        feed.push(&crate::telemetry::state::FfbFrame { arrival_s: 3.1, ..Default::default() });
        assert!(!feed.ready(3.1));
        assert_eq!(feed.at(3.1).front_lat_force, 0.0);
        for i in 1..=12 {
            feed.push(&crate::telemetry::state::FfbFrame { arrival_s: 3.1 + i as f64 * 0.016, ..Default::default() });
        }
        assert!(feed.ready(3.3));
    }

    #[test]
    fn healthy_demo_matches_direct_predictor_and_compute_after_arming() {
        use crate::telemetry::{demo::Replay, state::Latest, SharedTelemetry};
        let shared = SharedTelemetry::new(20777);
        let mut replay = Replay::default();
        let mut latest = Latest::default();
        let mut feed = super::MotionFeed::default();
        let mut baseline = super::TelemetryPredictor::new();
        let mut old = Engine::new();
        let mut new = Engine::new();
        let cfg = FfbSettings::default();
        let (a, b) = (driving(), driving());
        // Replay four minutes of 60 Hz frames on the 200 Hz output clock.
        let mut frame_no = 0;
        for tick in 0..48_000 {
            let seconds = tick as f64 / 200.0;
            if frame_no * 200 <= tick * 60 {
                assert!(replay.tick(&mut latest, &shared, 1.0 / 60.0));
                let mut frame = *shared.ffb_frame.load().newest();
                frame.arrival_s = frame_no as f64 / 60.0;
                frame_no += 1;
                baseline.push(&frame);
                feed.push(&frame);
            }
            let now = NOW + tick as i64 * 5;
            a.last_frame_advance_ms.store(now, Ordering::Relaxed);
            b.last_frame_advance_ms.store(now, Ordering::Relaxed);
            if !feed.ready(seconds) {
                assert!(tick < 40);
                old.release(&a, &baseline.at(seconds));
                new.output(&feed.at(seconds), &cfg, &b, now, DT, false);
                continue;
            }
            let x = old.compute(&baseline.at(seconds), &cfg, &a, now, DT);
            let y = new.output(&feed.at(seconds), &cfg, &b, now, DT, true);
            assert_eq!(
                [x.torque, x.friction, x.rumble, x.rumble_hz, x.damper_sat, x.coulomb].map(f32::to_bits),
                [y.torque, y.friction, y.rumble, y.rumble_hz, y.damper_sat, y.coulomb].map(f32::to_bits),
                "tick {tick}"
            );
        }
        assert!(!new.released);
    }

    #[test]
    fn a_driven_car_produces_force() {
        let stats = driving();
        let mut e = Engine::new();
        let t = settle(&mut e, &FfbSettings::default(), &stats, 400);
        assert!(t.abs() > 0.2, "expected real force mid-corner, got {t}");
    }

    #[test]
    fn every_safety_condition_releases_the_wheel() {
        type Arm = fn(&AppStats);
        let cases: [(&str, Arm); 5] = [
            ("frozen", |s| s.last_frame_advance_ms.store(NOW - 10_000, Ordering::Relaxed)),
            ("paused", |s| s.game_paused.store(true, Ordering::Relaxed)),
            ("ai in control", |s| s.ai_in_control.store(true, Ordering::Relaxed)),
            ("ai controls car", |s| s.ai_controls_car.store(true, Ordering::Relaxed)),
            ("re-arming", |s| s.frame_streak_start_ms.store(NOW + 1_990, Ordering::Relaxed)),
        ];
        // Speed Damping on, so there is a damper for the release to drop too.
        let c = FfbSettings { speed_damping_on: true, ..FfbSettings::default() };
        for (name, arm) in cases {
            let stats = driving();
            let mut e = Engine::new();
            // Loaded first, so the release has something to drop.
            assert!(settle(&mut e, &c, &stats, 400).abs() > 0.2);
            stats.last_frame_advance_ms.store(after(400), Ordering::Relaxed);
            arm(&stats);
            let out = e.compute(&cornering(), &c, &stats, after(400), DT);
            assert_eq!(out.torque, 0.0, "{name}: torque must be released");
            assert_eq!(out.friction, 0.0, "{name}: friction must be released");
            assert_eq!(out.rumble, 0.0, "{name}: rumble must be released");
        }
    }

    #[test]
    fn a_time_trial_start_holds_the_wheel_slack() {
        let stats = driving();
        stats.session_type.store(18, Ordering::Relaxed); // Time Trial
        let c = FfbSettings { tt_start_hold_sec: 3.0, ..FfbSettings::default() };
        let mut e = Engine::new();
        let out = e.compute(&cornering(), &c, &stats, NOW, DT);
        assert_eq!(out.torque, 0.0);
        // The lamp's answer must survive the release it explains.
        assert!(stats.tt_holding.load(Ordering::Relaxed), "tt_holding wiped by the release");
    }

    #[test]
    fn releasing_from_outside_compute_clears_the_run_state_lamps() {
        let stats = driving();
        stats.tt_holding.store(true, Ordering::Relaxed);
        stats.ai_run_up_held.store(true, Ordering::Relaxed);
        Engine::new().release(&stats, &FfbTelemetry::default());
        assert!(!stats.tt_holding.load(Ordering::Relaxed));
        assert!(!stats.ai_run_up_held.load(Ordering::Relaxed));
    }

    #[test]
    fn max_output_caps_force_and_friction() {
        let stats = driving();
        let c = FfbSettings {
            overall_strength: 3.0,
            max_output: 0.25,
            speed_damping_on: true,
            speed_damping_strength: 1.0,
            ..FfbSettings::default()
        };
        let mut e = Engine::new();
        let (mut peak, mut peak_f) = (0.0f32, 0.0f32);
        for i in 0..600 {
            let now = NOW + i * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let out = e.compute(&cornering(), &c, &stats, now, DT);
            assert!(out.torque.abs() <= 0.25 + 1e-6, "torque {} past the cap", out.torque);
            assert!(out.friction <= 0.25 + 1e-6);
            peak = peak.max(out.torque.abs());
            peak_f = peak_f.max(out.friction);
        }
        assert!(peak > 0.24, "a saturating input should reach the cap, peaked at {peak}");
        assert!(peak_f > 0.24, "the damper should reach the cap too, peaked at {peak_f}");
    }

    #[test]
    fn a_test_force_respects_max_output_too() {
        let stats = driving();
        let c = FfbSettings { test_force: 0.9, max_output: 0.1, ..FfbSettings::default() };
        let mut e = Engine::new();
        assert!((e.compute(&cornering(), &c, &stats, NOW, DT).torque - 0.1).abs() < 1e-6);
    }

    #[test]
    fn sanitized_settings_cannot_reverse_or_uncap_the_wheel() {
        let wild = FfbSettings {
            max_output: -0.5, overall_strength: f32::NAN,
            ffb_update_hz: 5, smoothing: 9.0, ..FfbSettings::default()
        }.sanitized();
        assert_eq!(wild.max_output, 0.0);
        assert_eq!(wild.overall_strength, FfbSettings::default().overall_strength);
        assert_eq!(wild.ffb_update_hz, super::FFB_MIN_HZ);
        assert_eq!(wild.smoothing, 0.5);
        // The defaults themselves are untouched.
        assert_eq!(FfbSettings::default().sanitized(), FfbSettings::default());
    }

    #[test]
    fn soft_start_ramps_in_after_a_release() {
        let stats = driving();
        let c = FfbSettings { soft_start_sec: 0.5, smoothing: 0.0, ..FfbSettings::default() };
        let mut e = Engine::new();
        let first = e.compute(&cornering(), &c, &stats, NOW, DT).torque.abs();
        let steady = settle(&mut e, &c, &stats, 400).abs();
        assert!(steady > 0.2);
        // One 5 ms tick of a 0.5 s ramp is 1% of the steady force.
        assert!(first < steady * 0.05, "first tick {first} vs steady {steady}");
    }
}

/// The review fixes and the tyre-model feel: worst-wheel lockups, the aligning
/// model, the slide-onset kick, the software rumble and soft clipping — each on
/// `Engine::compute` directly, like the safety tests above.
#[cfg(test)]
mod feel_tests {
    use super::safety_tests::{driving, DT, NOW};
    use super::{front_trails, CollapseMode, Engine, FfbSettings, FfbSignals, RumbleRenderer, TyreModel};
    use crate::telemetry::state::{AppStats, FfbTelemetry};
    use std::sync::atomic::Ordering;

    const DEG: f32 = std::f32::consts::PI / 180.0;

    /// `ticks` of compute on one fixed input (5 ms apart, the physics frame
    /// advancing with them); returns the last output.
    fn run(e: &mut Engine, c: &FfbSettings, stats: &AppStats, s: &FfbTelemetry, ticks: usize) -> FfbSignals {
        let mut out = FfbSignals::default();
        for i in 0..ticks {
            let now = NOW + i as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            out = e.compute(s, c, stats, now, DT);
        }
        out
    }

    fn settle(c: &FfbSettings, s: &FfbTelemetry) -> FfbSignals {
        run(&mut Engine::new(), c, &driving(), s, 400)
    }

    /// An engine whose learner has watched two minutes of corners on INTERS whose
    /// grip is 1.34 (brush tyre, full slide at 10.8°, as measured).
    fn taught_on_inters() -> Engine {
        use crate::telemetry::state::TYRE_INTER;
        let mut e = Engine::new();
        let tan_sl = 10.8f32.to_radians().tan();
        for k in 0..(120 * 60) {
            let t = k as f32 / 60.0;
            let peak = [5.4, 8.6, 11.9][(t / 6.0) as usize % 3];
            let shape = 1.0 - ((t % 6.0) / 3.0 - 1.0).abs();
            let a = (peak * shape).to_radians();
            let fz = 4000.0;
            let fy = 1.34 * (1.0 - (1.0 - (a.tan() / tan_sl).min(1.0)).powi(3)) * fz;
            let mut f = FfbTelemetry {
                speed_kmh: 160.0,
                front_slip_angles: [a; 2],
                front_lat_forces: [fy; 2],
                front_vert_forces: [fz; 2],
                ..Default::default()
            };
            f.disc.tyre = TYRE_INTER;
            e.learner.observe(&f, 1.0 / 60.0);
        }
        e
    }

    /// Torque on a steady corner after `secs` of driving it — long enough for
    /// grip compensation's multiplier to settle.
    fn torque_after(e: &mut Engine, c: &FfbSettings, secs: f32) -> f32 {
        run(e, c, &driving(), &cornering_at(1.0 * DEG), (secs / DT) as usize).torque
    }

    #[test]
    fn grip_compensation_off_changes_nothing_whatever_was_learned() {
        let off = FfbSettings::default();
        assert_eq!(off.grip_compensation, 0.0);
        let fresh = torque_after(&mut Engine::new(), &off, 2.0);
        assert_eq!(torque_after(&mut taught_on_inters(), &off, 2.0), fresh);
        // And on slicks with nothing learned it is exactly 1: no change either.
        let on = FfbSettings { grip_compensation: 1.0, ..off };
        assert_eq!(torque_after(&mut Engine::new(), &on, 2.0), fresh);
    }

    #[test]
    fn grip_compensation_gives_back_the_grip_part_of_the_weight() {
        let off = FfbSettings::default();
        let base = torque_after(&mut taught_on_inters(), &off, 2.0);
        let full = torque_after(&mut taught_on_inters(), &FfbSettings { grip_compensation: 1.0, ..off }, 2.0);
        let half = torque_after(&mut taught_on_inters(), &FfbSettings { grip_compensation: 0.5, ..off }, 2.0);
        let want = super::DRY_GRIP / 1.34;
        assert!((full / base - want).abs() < 0.03, "×{} for ×{want}", full / base);
        assert!((half / base - (1.0 + 0.5 * (want - 1.0))).abs() < 0.02, "×{}", half / base);
    }

    #[test]
    fn grip_compensation_steps_at_a_tyre_change_and_glides_otherwise() {
        use crate::telemetry::state::TYRE_SLICK;
        let mut e = taught_on_inters();
        e.update_grip_ratio(DT);
        let wet = e.grip_ratio;
        assert!((wet - super::DRY_GRIP / 1.34).abs() < 0.03, "×{wet} on inters, at once");
        // Onto slicks: back to 1 on the first tick, not 10 s later.
        let mut f = FfbTelemetry::default();
        f.disc.tyre = TYRE_SLICK;
        e.learner.observe(&f, 1.0 / 60.0);
        e.update_grip_ratio(DT);
        assert_eq!(e.grip_ratio, 1.0);
        // On the same tyre, a new reading is followed slowly: rain on slicks.
        let mut e = taught_on_inters();
        e.update_grip_ratio(DT);
        e.grip_ratio = 1.0;
        for _ in 0..(1.0 / DT) as usize {
            e.update_grip_ratio(DT);
        }
        assert!(e.grip_ratio < 1.03, "×{} one second in", e.grip_ratio);
    }

    #[test]
    fn grip_compensation_starts_at_the_pit_stop_and_is_bounded() {
        use crate::telemetry::state::TYRE_INTER;
        // Fresh inters, nothing learned yet: compensated from their assumed grip.
        let mut e = Engine::new();
        let mut f = FfbTelemetry::default();
        f.disc.tyre = TYRE_INTER;
        e.learner.observe(&f, 1.0 / 60.0);
        let on = FfbSettings { grip_compensation: 1.0, ..FfbSettings::default() };
        let t = torque_after(&mut e, &on, 2.0);
        let base = torque_after(&mut Engine::new(), &FfbSettings::default(), 2.0);
        assert!((t / base - super::DRY_GRIP / super::super::slide_angle::INTER_GRIP).abs() < 0.03, "×{}", t / base);
        // However low the grip reads, never more than GRIP_RATIO_MAX.
        let mut e = Engine::new();
        e.grip_ratio = 9.0;
        e.update_grip_ratio(DT);
        assert!(e.grip_ratio <= 9.0 && e.grip_gain(&on) > 1.0);
        for _ in 0..40_000 {
            e.update_grip_ratio(DT);
        }
        assert!((e.grip_ratio - 1.0).abs() < 1e-3, "settles back to 1 on slicks: {}", e.grip_ratio);
        assert!(super::GRIP_RATIO_MAX <= 1.35 && super::GRIP_RATIO_MIN == 1.0, "only ever gives weight back");
    }

    #[test]
    fn a_released_wheel_is_flagged_so_the_trace_can_skip_it() {
        let stats = driving();
        let mut e = Engine::new();
        assert!(e.released, "nothing has driven it yet");
        run(&mut e, &FfbSettings::default(), &stats, &cornering_at(0.0), 10);
        assert!(!e.released);
        stats.game_paused.store(true, Ordering::Relaxed);
        run(&mut e, &FfbSettings::default(), &stats, &cornering_at(0.0), 1);
        assert!(e.released, "a pause releases, and the trace must not record it");
        // A bench test is real output, released or not.
        let test = FfbSettings { test_force: 0.2, ..FfbSettings::default() };
        run(&mut e, &test, &stats, &cornering_at(0.0), 1);
        assert!(!e.released);
    }


    fn braking(fl: f32, fr: f32) -> FfbTelemetry {
        FfbTelemetry { speed_kmh: 150.0, brake: 1.0, slip_ratios: [0.0, 0.0, fl, fr], ..Default::default() }
    }

    /// The same front force at a given slip angle on both front tyres.
    fn cornering_at(alpha: f32) -> FfbTelemetry {
        FfbTelemetry {
            speed_kmh: 180.0,
            front_lat_force: 6000.0,
            front_lat_forces: [3600.0, 2400.0],
            front_slip_angle: alpha,
            front_slip_angles: [alpha, alpha],
            ..Default::default()
        }
    }

    fn aligning() -> FfbSettings {
        FfbSettings { tyre_model: TyreModel::Aligning, ..FfbSettings::default() }
    }

    /// `cornering_at` with the front tyres loaded, as the limit maths needs.
    fn loaded_at(alpha: f32) -> FfbTelemetry {
        FfbTelemetry { front_vert_forces: [4000.0, 4000.0], ..cornering_at(alpha) }
    }

    /// The angle where a tyre that fully slides at `slide_deg` has its peak grip.
    fn peak_deg(slide_deg: f32) -> f32 {
        super::PEAK_FRAC * slide_deg
    }

    #[test]
    fn the_limit_cue_drops_the_force_past_the_peak_grip_angle_and_not_before() {
        // Nothing learned: the peak is PEAK_FRAC × the slider's 10°.
        let base = FfbSettings::default();
        let cue = FfbSettings { limit_cue_on: true, ..base };
        let pk = peak_deg(base.trail_collapse_deg);
        for c in [cue, FfbSettings { tyre_model: TyreModel::Aligning, ..cue }] {
            let off = FfbSettings { limit_cue_on: false, ..c };
            // Below the onset nothing changes, in either model.
            let s = loaded_at(0.8 * pk * DEG);
            assert_eq!(settle(&c, &s).torque, settle(&off, &s).torque, "{:?} below the onset", c.tyre_model);
            // At onset + span the full depth is off the force.
            let s = loaded_at((c.limit_cue_onset + super::effects::LIMIT_SPAN) * pk * DEG);
            let ratio = settle(&c, &s).torque / settle(&off, &s).torque;
            assert!((ratio - (1.0 - c.limit_cue_depth)).abs() < 0.01, "{:?}: ×{ratio}", c.tyre_model);
        }
    }

    #[test]
    fn the_limit_cue_leaves_full_scale_force_meaning_the_same() {
        // The Auto-Max-Force tracker reads the force before the drop.
        let s = loaded_at(peak_deg(10.0) * 1.5 * DEG);
        let (mut on, mut off) = (Engine::new(), Engine::new());
        run(&mut on, &FfbSettings { limit_cue_on: true, ..FfbSettings::default() }, &driving(), &s, 400);
        run(&mut off, &FfbSettings::default(), &driving(), &s, 400);
        assert_eq!(on.lat_force_lp, off.lat_force_lp);
    }

    #[test]
    fn the_limit_cue_fades_out_at_low_speed() {
        let cue = FfbSettings { limit_cue_on: true, min_speed_kmh: 0.0, ..FfbSettings::default() };
        let off = FfbSettings { limit_cue_on: false, ..cue };
        let slow = FfbTelemetry { speed_kmh: 35.0, ..loaded_at(peak_deg(10.0) * 1.5 * DEG) };
        assert_eq!(settle(&cue, &slow).torque, settle(&off, &slow).torque);
    }

    #[test]
    fn the_limit_cue_follows_the_learned_tyre() {
        // Tyres that really slide at 5°: the cue comes in past ~3.2°, where the
        // slider's 10° would still call it far from the limit.
        let cue = FfbSettings { limit_cue_on: true, ..FfbSettings::default() };
        let off = FfbSettings { limit_cue_on: false, ..cue };
        let s = loaded_at(peak_deg(5.0) * 1.4 * DEG);
        let at = |c: &FfbSettings| run(&mut taught(5.0), c, &driving(), &s, 400).torque;
        assert!(at(&cue) / at(&off) < 0.8, "×{}", at(&cue) / at(&off));
        assert_eq!(settle(&cue, &s).torque, settle(&off, &s).torque, "untaught: 10° says not yet");
    }

    #[test]
    fn scrub_on_the_tyre_limit_waits_for_the_limit_and_needs_no_lateral_g() {
        use super::ScrubTrigger;
        let fixed = FfbSettings::default();
        let limit = FfbSettings { scrub_trigger: ScrubTrigger::Limit, ..fixed };
        // cornering_at carries no lateral g, which Fixed requires.
        let past = loaded_at(peak_deg(10.0) * 1.5 * DEG);
        assert_eq!(settle(&fixed, &past).rumble, 0.0);
        assert!(settle(&limit, &past).rumble > 0.1, "{}", settle(&limit, &past).rumble);
        // Below the peak it is silent, however far past Fixed's 5.2° it is.
        let below = FfbTelemetry { lateral_g: 3.0, ..loaded_at(peak_deg(10.0) * 0.95 * DEG) };
        assert!(settle(&fixed, &below).rumble > 0.1);
        assert_eq!(settle(&limit, &below).rumble, 0.0);
    }

    #[test]
    fn the_limit_gauges_reach_the_page_under_the_names_it_reads() {
        // FfbScreen reads g.frontLimit and g.limitDeg.
        let json = serde_json::to_value(super::FfbGauges::default()).unwrap();
        assert!(json["frontLimit"].is_number());
        assert_eq!(json["limitDeg"].as_array().map(|a| a.len()), Some(2));
    }

    #[test]
    fn the_front_limit_channel_waits_for_a_believed_fit() {
        let c = FfbSettings::default();
        let s = loaded_at(peak_deg(5.0) * DEG);
        // Untaught: the 10° slider is a guess, so nothing is published.
        let stats = AppStats::default();
        Engine::new().note_front_limit(&c, &s, &stats);
        assert_eq!(stats.take_front_limit(), None);
        // Taught on tyres that slide at 5°: at their peak angle it reads ~1.
        let e = taught(5.0);
        e.note_front_limit(&c, &s, &stats);
        let v = stats.take_front_limit().expect("a believed fit publishes");
        assert!((v - 1.0).abs() < 0.12, "{v}");
        assert_eq!(stats.take_front_limit(), None, "taken once");
        // A peak-hold between snapshots, and below the learner's floor, zero.
        e.note_front_limit(&c, &loaded_at(peak_deg(5.0) * 1.3 * DEG), &stats);
        e.note_front_limit(&c, &s, &stats);
        assert!(stats.take_front_limit().unwrap() > 1.2);
        e.note_front_limit(&c, &FfbTelemetry { speed_kmh: 40.0, ..s }, &stats);
        assert_eq!(stats.take_front_limit(), Some(0.0));
    }

    #[test]
    fn a_one_wheel_lock_judders_as_hard_as_a_lock_on_both() {
        let c = FfbSettings::default();
        let one = settle(&c, &braking(-0.20, -0.02)).rumble;
        let both = settle(&c, &braking(-0.20, -0.20)).rumble;
        assert!(one > 0.1, "a one-wheel lock must judder, got {one}");
        assert!((one - both).abs() < 1e-6, "one wheel {one} vs both {both}");
        // What averaging the pair used to report for the same lock.
        let averaged = settle(&c, &braking(-0.11, -0.11)).rumble;
        assert!(one > averaged * 2.5, "{one} vs the old averaged {averaged}");
    }

    #[test]
    fn a_rear_lock_on_a_lift_and_downshift_judders_with_the_brake_untouched() {
        let lift = FfbTelemetry { speed_kmh: 150.0, slip_ratios: [-0.30, -0.05, 0.0, 0.0], ..Default::default() };
        let c = FfbSettings::default();
        assert!(settle(&c, &lift).rumble > 0.05, "a locked rear must judder");
        // On the power that slip is not a lock, and Rear Lockup 0 turns it off.
        assert_eq!(settle(&c, &FfbTelemetry { throttle: 1.0, ..lift }).rumble, 0.0);
        let off = FfbSettings { rear_lockup_strength: 0.0, ..FfbSettings::default() };
        assert_eq!(settle(&off, &lift).rumble, 0.0);
    }

    #[test]
    fn front_and_rear_lockups_each_judder_at_their_own_pitch() {
        let c = FfbSettings { lockup_hz: 40.0, rear_lockup_hz: 15.0, ..FfbSettings::default() };
        // A rear lock alone plays the rear pitch (plus up to +30% for severity),
        // whatever the front's is set to...
        let lift = FfbTelemetry { speed_kmh: 150.0, slip_ratios: [-0.30, -0.05, 0.0, 0.0], ..Default::default() };
        let rear = settle(&c, &lift).rumble_hz;
        assert!((15.0..=15.0 * 1.3 + 1e-3).contains(&rear), "rear lock at {rear} Hz");
        // ...and a front lock alone the front's.
        let stamp = FfbTelemetry { speed_kmh: 150.0, brake: 1.0, slip_ratios: [0.0, 0.0, -0.30, -0.05], ..Default::default() };
        let front = settle(&c, &stamp).rumble_hz;
        assert!((40.0..=40.0 * 1.3 + 1e-3).contains(&front), "front lock at {front} Hz");
    }

    #[test]
    fn one_wheel_wheelspin_is_not_halved_either() {
        let c = FfbSettings::default();
        let spin = |rl: f32, rr: f32| FfbTelemetry { speed_kmh: 80.0, throttle: 1.0, slip_ratios: [rl, rr, 0.0, 0.0], ..Default::default() };
        let one = settle(&c, &spin(0.02, 0.40)).rumble;
        let both = settle(&c, &spin(0.40, 0.40)).rumble;
        assert!(one > 0.05 && (one - both).abs() < 1e-6, "one {one} vs both {both}");
    }

    #[test]
    fn the_aligning_model_matches_classic_at_small_slip() {
        let classic = settle(&FfbSettings::default(), &cornering_at(0.0)).torque;
        let aligning0 = settle(&aligning(), &cornering_at(0.0)).torque;
        assert!(classic > 0.2);
        assert!((aligning0 - classic).abs() < 1e-6, "aligning {aligning0} vs classic {classic} at zero slip");
        let aligning_small = settle(&aligning(), &cornering_at(0.05 * DEG)).torque;
        assert!((aligning_small - classic).abs() <= classic * 0.01, "{aligning_small} vs {classic}");
    }

    #[test]
    fn the_aligning_model_lightens_progressively_down_to_the_full_slide_weight() {
        let c = aligning(); // collapse 10°, full-slide weight 0.5
        let full = settle(&c, &cornering_at(0.0)).torque;
        let mut prev = full;
        for deg in [2.0f32, 4.0, 6.0, 8.0, 10.0] {
            let t = settle(&c, &cornering_at(deg * DEG)).torque;
            assert!(t < prev, "not lighter at {deg}°: {prev} -> {t}");
            prev = t;
        }
        // At and past the collapse angle only the mechanical share is left.
        for deg in [10.0f32, 14.0] {
            let t = settle(&c, &cornering_at(deg * DEG)).torque;
            assert!((t / full - 0.5).abs() < 1e-3, "{deg}°: {t} of {full}");
        }
        // Weight at Full Slide sets that floor.
        let c3 = FfbSettings { full_slide_weight: 0.3, ..aligning() };
        let t = settle(&c3, &cornering_at(12.0 * DEG)).torque;
        assert!((t / full - 0.3).abs() < 1e-3);
    }

    /// An engine whose tyre learner has watched two minutes of corners on a
    /// brush tyre that fully slides at `slide_deg`.
    fn taught(slide_deg: f32) -> Engine {
        let mut e = Engine::new();
        let tan_sl = slide_deg.to_radians().tan();
        for k in 0..(120 * 60) {
            let t = k as f32 / 60.0;
            let peak = [0.5, 0.8, 1.1][(t / 6.0) as usize % 3] * slide_deg;
            let shape = 1.0 - ((t % 6.0) / 3.0 - 1.0).abs();
            let a = (peak * shape).to_radians();
            let psi = (a.tan() / tan_sl).min(1.0);
            let fz = 4000.0;
            let fy = 1.6 * (1.0 - (1.0 - psi).powi(3)) * fz;
            let f = FfbTelemetry {
                speed_kmh: 160.0,
                front_slip_angles: [a; 2],
                front_lat_forces: [fy; 2],
                front_vert_forces: [fz; 2],
                ..Default::default()
            };
            e.learner.observe(&f, 1.0 / 60.0);
        }
        e
    }

    fn auto_collapse() -> FfbSettings {
        FfbSettings { trail_collapse_mode: CollapseMode::Auto, ..aligning() }
    }

    #[test]
    fn auto_with_nothing_learned_is_the_fixed_angle() {
        let per_tyre = FfbSettings { trail_collapse_mode: CollapseMode::PerTyre, ..aligning() };
        for deg in [1.0, 4.0, 9.0, 14.0] {
            let s = FfbTelemetry { front_vert_forces: [5400.0, 2400.0], ..cornering_at(deg * DEG) };
            assert_eq!(settle(&auto_collapse(), &s).torque, settle(&aligning(), &s).torque, "{deg}°");
            assert_eq!(settle(&per_tyre, &s).torque, settle(&aligning(), &s).torque, "{deg}°");
        }
    }

    /// An engine whose learner has watched two minutes of corners on a tyre
    /// that, like the game's, slides later the more load it carries: the
    /// outside front at ~5400 N lets go at 8.4°, the inside one at ~2400 N at 5.4°.
    fn taught_by_load() -> Engine {
        let mut e = Engine::new();
        let slide = |fz: f32| (4.5 + (fz - 1500.0) / 1000.0).to_radians().tan();
        for k in 0..(150 * 60) {
            let t = k as f32 / 60.0;
            let peak = [4.0, 6.5, 9.0][(t / 6.0) as usize % 3];
            let shape = 1.0 - ((t % 6.0) / 3.0 - 1.0).abs();
            let (fz_o, fz_i) = (5200.0 + 400.0 * shape, 2600.0 - 400.0 * shape);
            let (a_o, a_i) = ((peak * shape).to_radians(), (peak * shape * 1.15).to_radians());
            let fy = |a: f32, fz: f32| 1.7 * (1.0 - (1.0 - (a.tan() / slide(fz)).min(1.0)).powi(3)) * fz;
            let f = FfbTelemetry {
                speed_kmh: 160.0,
                front_slip_angles: [a_o, a_i],
                front_lat_forces: [fy(a_o, fz_o), fy(a_i, fz_i)],
                front_vert_forces: [fz_o, fz_i],
                ..Default::default()
            };
            e.learner.observe(&f, 1.0 / 60.0);
        }
        e
    }

    #[test]
    fn per_tyre_gives_each_front_the_angle_for_its_own_load() {
        let e = taught_by_load();
        let per_tyre = FfbSettings { trail_collapse_mode: CollapseMode::PerTyre, ..aligning() };
        // Turning left: the loaded outside tyre is FR.
        let s = FfbTelemetry { front_vert_forces: [2400.0, 5400.0], ..cornering_at(5.0 * DEG) };
        let [fl, fr] = e.collapse_degs(&per_tyre, &s);
        assert!((fl - 5.4).abs() < 0.6 && (fr - 8.4).abs() < 0.6, "FL {fl}° FR {fr}°");
        // Auto hands both the compromise between them.
        let [al, ar] = e.collapse_degs(&auto_collapse(), &s);
        assert_eq!(al, ar);
        assert!(al > fl + 0.5 && al < fr - 0.5, "{fl} < {al} < {fr}");
        // So at the same slip the outside tyre keeps more of its trail than
        // Auto gives it, and the inside one less.
        let (tp, ta) = (front_trails(&s, [fl, fr], 0.5), front_trails(&s, [al, ar], 0.5));
        assert!(tp[1] > ta[1] + 0.02 && tp[0] < ta[0] - 0.02, "per tyre {tp:?} vs auto {ta:?}");
        // The weight transfer reaches the angles, and the angle follows the
        // tyre, not the side: mirrored loads give mirrored angles.
        let m = FfbTelemetry { front_vert_forces: [5400.0, 2400.0], ..s };
        assert_eq!(e.collapse_degs(&per_tyre, &m), [fr, fl]);
    }

    #[test]
    fn auto_lightens_the_wheel_where_the_tyres_actually_slide() {
        // Trail Collapse Angle left at 10°; the tyres really let go at 5°.
        let c = auto_collapse();
        assert!((taught(5.0).collapse_degs(&c, &cornering_at(0.0))[0] - 5.0).abs() < 0.4);
        let at = |c: &FfbSettings, deg: f32| run(&mut taught(5.0), c, &driving(), &cornering_at(deg * DEG), 400).torque;
        let full = at(&c, 0.0);
        // Lighter than the fixed angle at the same slip...
        assert!(at(&c, 3.0) < at(&aligning(), 3.0) * 0.95, "{} vs {}", at(&c, 3.0), at(&aligning(), 3.0));
        // ...and down to the full-slide weight by the angle the tyres slide at,
        // where the fixed 10° still has trail left.
        assert!((at(&c, 5.5) / full - 0.5).abs() < 0.02, "{}", at(&c, 5.5) / full);
        assert!(at(&aligning(), 5.5) / full > 0.57);
        // Fixed means fixed, whatever has been learned.
        let fresh = settle(&aligning(), &cornering_at(3.0 * DEG)).torque;
        assert_eq!(at(&aligning(), 3.0), fresh);
    }

    #[test]
    fn switching_tyre_model_restarts_the_peak() {
        let stats = driving();
        let mut e = Engine::new();
        run(&mut e, &FfbSettings::default(), &stats, &cornering_at(0.0), 400);
        let peak = stats.get_peak_lat_force();
        assert!(peak > 5000.0, "classic peak {peak}");
        run(&mut e, &aligning(), &stats, &cornering_at(0.0), 1);
        assert!(stats.get_peak_lat_force() < peak * 0.1, "peak survived the switch");
    }

    /// Two engines fed the same sideslip history, one with the kick on.
    /// Returns (with − without) at the end of each phase: constant sideslip,
    /// growing, then shrinking.
    fn kick_phases(invert: bool) -> (f32, f32, f32, f32) {
        let on = FfbSettings { slide_kick: 1.0, invert_force: invert, ..FfbSettings::default() };
        let off = FfbSettings { slide_kick: 0.0, invert_force: invert, ..FfbSettings::default() };
        let (sa, sb) = (driving(), driving());
        let (mut a, mut b) = (Engine::new(), Engine::new());
        let mut beta = 0.1f32;
        let mut tick = 0i64;
        let mut step = |beta: f32| {
            // Rear sliding, front not: the oversteer cue's gate is fully open.
            let s = FfbTelemetry { speed_kmh: 150.0, rear_slip_angle: 8.0 * DEG, sideslip: beta, ..Default::default() };
            let now = NOW + tick * 5;
            tick += 1;
            sa.last_frame_advance_ms.store(now, Ordering::Relaxed);
            sb.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let ta = a.compute(&s, &on, &sa, now, DT).torque;
            let tb = b.compute(&s, &off, &sb, now, DT).torque;
            (ta, tb)
        };
        let mut last = (0.0, 0.0);
        for _ in 0..400 {
            last = step(beta);
        }
        let constant = last.0 - last.1;
        for _ in 0..100 {
            beta += 0.6 * DT; // growing at 0.6 rad/s
            last = step(beta);
        }
        let growing = last.0 - last.1;
        let cue_sign = last.1.signum();
        for _ in 0..100 {
            beta -= 0.6 * DT; // the driver catching it
            last = step(beta);
        }
        let shrinking = last.0 - last.1;
        (constant, growing, shrinking, cue_sign)
    }

    #[test]
    fn the_slide_kick_fires_only_while_a_slide_grows_and_pushes_like_the_oversteer_cue() {
        let (constant, growing, shrinking, cue) = kick_phases(false);
        assert!(constant.abs() < 1e-4, "kick with a steady slide: {constant}");
        assert!(growing.abs() > 0.05, "no kick while the slide grew: {growing}");
        assert_eq!(growing.signum(), cue, "kick {growing} opposes the oversteer cue");
        assert!(shrinking.abs() < 1e-3, "kick while catching the slide: {shrinking}");
        // Invert Force flips it together with the cue.
        let (_, growing_inv, _, cue_inv) = kick_phases(true);
        assert_eq!(growing_inv.signum(), cue_inv);
        assert_eq!(growing_inv.signum(), -growing.signum());
    }

    #[test]
    fn the_software_renderer_vibrates_through_the_torque_and_silences_the_device_sine() {
        let lock = braking(-0.30, -0.30);
        // Device: the sine carries it, the torque does not oscillate.
        let mut e = Engine::new();
        let out = run(&mut e, &FfbSettings::default(), &driving(), &lock, 400);
        assert!(out.rumble > 0.1);
        assert_eq!(e.out_fx, 0.0);
        // Software: the device sine is silent and the vibration rides the torque.
        let c = FfbSettings { rumble_renderer: RumbleRenderer::Software, ..FfbSettings::default() };
        let stats = driving();
        let mut e = Engine::new();
        run(&mut e, &c, &stats, &lock, 400);
        let (mut rises, mut prev) = (0, 0.0f32);
        for i in 0..200 {
            let now = NOW + (400 + i) as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let out = e.compute(&lock, &c, &stats, now, DT);
            assert_eq!(out.rumble, 0.0, "device sine left on");
            if prev < 0.0 && e.out_fx >= 0.0 {
                rises += 1;
            }
            prev = e.out_fx;
        }
        // One second at the lockup pitch, raised by severity (28 Hz × 1.24).
        assert!((33..=36).contains(&rises), "{rises} cycles in 1 s");
    }

    #[test]
    fn max_output_caps_the_sum_with_the_vibration_in_it() {
        let c = FfbSettings {
            overall_strength: 1.0,
            max_output: 0.3,
            rumble_renderer: RumbleRenderer::Software,
            lockup_strength: 1.0,
            ..FfbSettings::default()
        };
        let s = FfbTelemetry { front_lat_force: 15000.0, ..braking(-0.4, -0.4) };
        let stats = driving();
        let mut e = Engine::new();
        let mut peak = 0.0f32;
        for i in 0..800 {
            let now = NOW + i as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let t = e.compute(&s, &c, &stats, now, DT).torque;
            assert!(t.abs() <= 0.3 + 1e-6, "torque {t} past the cap");
            peak = peak.max(t.abs());
        }
        assert!(peak > 0.29);
    }

    #[test]
    fn soft_clip_rounds_an_overdriven_peak_and_leaves_the_rest_alone() {
        // Peak Load-Up at full on a tyre at 75% of the 8° scale pushes the base
        // past full scale (×1.3), which the hard clamp flattens to exactly 1.
        let hot = |fy: f32| FfbTelemetry {
            speed_kmh: 180.0,
            front_lat_force: fy,
            front_slip_angle: 6.0 * DEG,
            ..Default::default()
        };
        let hard = FfbSettings { peak_emphasis: 1.0, ..FfbSettings::default() };
        let soft = FfbSettings { soft_clip: 0.3, ..hard };
        let h = settle(&hard, &hot(12000.0)).torque;
        let s = settle(&soft, &hot(12000.0)).torque;
        assert!((h - 1.0).abs() < 1e-6, "hard clamp gave {h}");
        assert!(s < 1.0 && s > 0.9, "soft clip gave {s}");
        // Below the knee the two agree exactly.
        let h = settle(&hard, &hot(4000.0)).torque;
        let s = settle(&soft, &hot(4000.0)).torque;
        assert!(h < 0.7);
        assert_eq!(h, s);
    }

    #[test]
    fn test_rumble_exercises_the_selected_renderer() {
        let device = FfbSettings { test_rumble: 0.5, ..FfbSettings::default() };
        let out = settle(&device, &FfbTelemetry::default());
        assert_eq!((out.torque, out.rumble), (0.0, 0.5));
        let software = FfbSettings { rumble_renderer: RumbleRenderer::Software, ..device };
        let stats = driving();
        let mut e = Engine::new();
        let (mut lo, mut hi) = (0.0f32, 0.0f32);
        for i in 0..200 {
            let out = e.compute(&FfbTelemetry::default(), &software, &stats, NOW + i * 5, DT);
            assert_eq!(out.rumble, 0.0);
            lo = lo.min(out.torque);
            hi = hi.max(out.torque);
        }
        assert!(lo < -0.4 && hi > 0.4, "software test rumble swung {lo}..{hi}");
    }

    /// The new paths hold state of their own (oscillators, a sideslip rate), so
    /// every release condition must silence them too — not just the old outputs.
    #[test]
    fn every_safety_condition_releases_the_new_effects_too() {
        type Arm = fn(&AppStats);
        let cases: [(&str, Arm); 5] = [
            ("frozen", |s| s.last_frame_advance_ms.store(NOW - 10_000, Ordering::Relaxed)),
            ("paused", |s| s.game_paused.store(true, Ordering::Relaxed)),
            ("ai in control", |s| s.ai_in_control.store(true, Ordering::Relaxed)),
            ("ai controls car", |s| s.ai_controls_car.store(true, Ordering::Relaxed)),
            ("re-arming", |s| s.frame_streak_start_ms.store(NOW + 1_990, Ordering::Relaxed)),
        ];
        let c = FfbSettings {
            tyre_model: TyreModel::Aligning,
            trail_collapse_mode: CollapseMode::Auto,
            rumble_renderer: RumbleRenderer::Software,
            slide_kick: 1.0,
            soft_clip: 0.3,
            ..FfbSettings::default()
        };
        // Cornering hard, locking a front, rear stepping out.
        let s = FfbTelemetry {
            speed_kmh: 150.0,
            brake: 1.0,
            front_lat_force: 9000.0,
            front_lat_forces: [5000.0, 4000.0],
            front_slip_angles: [3.0 * DEG, 4.0 * DEG],
            front_slip_angle: 3.5 * DEG,
            rear_slip_angle: 8.0 * DEG,
            sideslip: 0.1,
            slip_ratios: [0.0, 0.0, -0.3, -0.05],
            ..Default::default()
        };
        for (name, arm) in cases {
            let stats = driving();
            let mut e = Engine::new();
            let loaded = run(&mut e, &c, &stats, &s, 400);
            assert!(loaded.torque.abs() > 0.05, "{name}: nothing to release");
            stats.last_frame_advance_ms.store(NOW + 400 * 5, Ordering::Relaxed);
            arm(&stats);
            let out = e.compute(&s, &c, &stats, NOW + 400 * 5, DT);
            assert_eq!((out.torque, out.friction, out.rumble), (0.0, 0.0, 0.0), "{name}");
            assert_eq!((e.out_base, e.out_fx), (0.0, 0.0), "{name}: effects left running");
        }
    }

    /// Every road, event and column effect switched on at once.
    fn everything_on() -> FfbSettings {
        FfbSettings {
            kerb_on: true,
            surface_on: true,
            shift_on: true,
            abs_on: true,
            tyre_damage_on: true,
            brake_tick_on: true,
            low_speed_on: true,
            speed_damping_on: true,
            brake_damper_on: true,
            ..FfbSettings::default()
        }
    }

    /// On a kerb and gravel, in gear, braking with the fronts pulling unevenly —
    /// enough for every effect to have something to say.
    fn busy() -> FfbTelemetry {
        let mut t = FfbTelemetry {
            speed_kmh: 40.0,
            brake: 0.5,
            front_lat_force: 6000.0,
            front_lat_forces: [3500.0, 2500.0],
            front_lon_force: -9000.0,
            front_lon_forces: [-6000.0, -3000.0],
            slip_ratios: [0.0, 0.0, -0.10, -0.06],
            front_wheel_speeds: [10.0, 11.0],
            ..Default::default()
        };
        t.disc.surface = [1, 4, 1, 7];
        t.disc.gear = 3;
        t.disc.abs = true;
        t.disc.tyre_damage = [60, 20];
        t
    }

    #[test]
    fn every_safety_condition_releases_the_road_event_and_column_effects_too() {
        type Arm = fn(&AppStats);
        let cases: [(&str, Arm); 5] = [
            ("frozen", |s| s.last_frame_advance_ms.store(NOW - 10_000, Ordering::Relaxed)),
            ("paused", |s| s.game_paused.store(true, Ordering::Relaxed)),
            ("ai in control", |s| s.ai_in_control.store(true, Ordering::Relaxed)),
            ("ai controls car", |s| s.ai_controls_car.store(true, Ordering::Relaxed)),
            ("re-arming", |s| s.frame_streak_start_ms.store(NOW + 1_990, Ordering::Relaxed)),
        ];
        for (name, arm) in cases {
            let stats = driving();
            let mut e = Engine::new();
            let loaded = run(&mut e, &everything_on(), &stats, &busy(), 400);
            assert!(loaded.coulomb > 0.0 && e.out_fx != 0.0, "{name}: nothing to release");
            stats.last_frame_advance_ms.store(NOW + 400 * 5, Ordering::Relaxed);
            arm(&stats);
            let out = e.compute(&busy(), &everything_on(), &stats, NOW + 400 * 5, DT);
            assert_eq!((out.torque, out.friction, out.rumble, out.coulomb), (0.0, 0.0, 0.0, 0.0), "{name}");
            assert_eq!(e.out_fx, 0.0, "{name}: effects left running");
        }
    }

    #[test]
    fn max_output_caps_the_sum_with_every_effect_on() {
        let c = FfbSettings { overall_strength: 1.0, max_output: 0.3, ..everything_on() };
        let s = FfbTelemetry { front_lat_force: 15000.0, front_lat_forces: [8000.0, 7000.0], ..busy() };
        let stats = driving();
        let mut e = Engine::new();
        for i in 0..800 {
            let now = NOW + i as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let out = e.compute(&s, &c, &stats, now, DT);
            assert!(out.torque.abs() <= 0.3 + 1e-6, "torque {} past the cap", out.torque);
            assert!(out.coulomb <= 0.3 + 1e-6 && out.friction <= 0.3 + 1e-6);
            assert!(out.damper_sat <= 0.3 + 1e-6);
        }
    }

    #[test]
    fn low_speed_weight_is_there_crawling_and_gone_at_speed() {
        let c = FfbSettings { low_speed_on: true, ..FfbSettings::default() };
        let crawl = settle(&c, &FfbTelemetry { speed_kmh: 8.0, ..Default::default() }).coulomb;
        let fast = settle(&c, &FfbTelemetry { speed_kmh: 150.0, ..Default::default() }).coulomb;
        assert!(crawl > 0.1, "{crawl}");
        assert_eq!(fast, 0.0);
        // Off, there is none at any speed.
        assert_eq!(settle(&FfbSettings::default(), &FfbTelemetry { speed_kmh: 8.0, ..Default::default() }).coulomb, 0.0);
    }

    #[test]
    fn speed_sensitive_damping_firms_with_speed_and_eases_as_the_front_slides() {
        let c = FfbSettings { speed_damping_on: true, ..FfbSettings::default() };
        let at = |speed: f32, slip_deg: f32| {
            settle(&c, &FfbTelemetry { speed_kmh: speed, front_slip_angle: slip_deg * DEG, ..Default::default() }).friction
        };
        assert!(at(220.0, 0.0) > at(60.0, 0.0) * 1.5, "{} vs {}", at(220.0, 0.0), at(60.0, 0.0));
        assert!(at(150.0, 8.0) < at(150.0, 0.0) * 0.6);
    }

    #[test]
    fn the_app_adds_no_damper_unless_an_effect_asks_for_one() {
        let corner = FfbTelemetry { speed_kmh: 150.0, front_slip_angle: 8.0 * DEG, rear_slip_angle: 3.0 * DEG, ..Default::default() };
        assert_eq!(settle(&FfbSettings::default(), &corner).friction, 0.0);
    }

    #[test]
    fn braking_weight_on_the_base_damper_replaces_the_software_one() {
        let braking = |steer: f32| FfbTelemetry {
            speed_kmh: 150.0,
            brake: 1.0,
            front_lon_force: -18000.0,
            steer,
            ..Default::default()
        };
        let c = FfbSettings { brake_damper_on: true, ..FfbSettings::default() };
        let stats = driving();
        // Turning the wheel under braking: the software damper pushes back...
        let mut sw = Engine::new();
        let mut base = Engine::new();
        let (mut sw_t, mut base_t, mut base_f) = (0.0f32, 0.0f32, 0.0f32);
        for i in 0..400 {
            let now = NOW + i as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let s = braking(i as f32 * 0.001);
            sw_t = sw.compute(&s, &FfbSettings::default(), &stats, now, DT).torque;
            let o = base.compute(&s, &c, &stats, now, DT);
            base_t = o.torque;
            base_f = o.friction;
        }
        assert!(sw_t.abs() > 0.003, "software braking weight missing: {sw_t}");
        // ...while on the base damper the torque stays clean and the damper firms up.
        assert!(base_t.abs() < 1e-4, "torque {base_t}");
        let plain = settle(&FfbSettings::default(), &braking(0.0)).friction;
        assert!(base_f > plain + 0.1, "{base_f} vs {plain}");
    }

    #[test]
    fn a_rumble_cue_switched_off_is_silent_and_the_others_are_not() {
        let lock = braking(-0.30, -0.30);
        let off = FfbSettings { lockup_on: false, ..FfbSettings::default() };
        assert_eq!(settle(&off, &lock).rumble, 0.0);
        let spin = FfbTelemetry { speed_kmh: 80.0, throttle: 1.0, slip_ratios: [0.4, 0.4, 0.0, 0.0], ..Default::default() };
        assert!(settle(&off, &spin).rumble > 0.05, "wheelspin went with it");
    }

    #[test]
    fn the_road_and_event_effects_ride_the_torque_after_the_smoother() {
        let c = FfbSettings { kerb_on: true, smoothing: 0.5, ..FfbSettings::default() };
        let mut s = FfbTelemetry { speed_kmh: 150.0, ..Default::default() };
        s.disc.surface = [0, 0, 1, 1];
        let stats = driving();
        let mut e = Engine::new();
        run(&mut e, &c, &stats, &s, 200);
        // Even at the heaviest smoothing the kerb's ~30 Hz arrives whole: it is
        // added after the smoother, which would otherwise flatten it.
        let (mut lo, mut hi) = (0.0f32, 0.0f32);
        for i in 0..200 {
            let now = NOW + (200 + i) as i64 * 5;
            stats.last_frame_advance_ms.store(now, Ordering::Relaxed);
            let t = e.compute(&s, &c, &stats, now, DT).torque;
            lo = lo.min(t);
            hi = hi.max(t);
        }
        assert!(hi > 0.08 && lo < -0.08, "{lo}..{hi}");
    }
}
