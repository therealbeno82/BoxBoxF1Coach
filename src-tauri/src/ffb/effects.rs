//! Pure building blocks for the FFB engine: the tyre-trail curve behind the
//! aligning-torque model, the soft clipper, the Min Force lift and the software
//! oscillators the rumble can be rendered with. No engine state and no SDL here,
//! so each piece is pinned by its own tests below — the way the safety paths in
//! `engine.rs` are.

use std::f32::consts::TAU;

use super::settings::{clampf, signf, FfbSettings};
use super::slide_angle::PEAK_FRAC;
use crate::telemetry::state::FfbTelemetry;

// ── Aligning torque ──

/// Share of a tyre's steering torque still there at slip angle `alpha_abs`
/// (rad), when its pneumatic trail has collapsed to nothing at `collapse` (rad)
/// and `full_slide_weight` — the mechanical trail's share — always remains.
///
/// The pneumatic part is the brush model's trail ratio. With ψ = |α| / α_c:
/// t(ψ) / t(0) = (1 − ψ)³ / (1 − ψ + ψ²/3), which is 1 at zero slip, 0 at full
/// slide, and falls fastest early. That early fall is why a real wheel goes light
/// BEFORE the lateral force peaks — the cue the classic model fakes with a
/// threshold at 65% of a fixed 8°.
pub fn trail_factor(alpha_abs: f32, collapse: f32, full_slide_weight: f32) -> f32 {
    let w = clampf(full_slide_weight, 0.0, 1.0);
    if !(collapse > 1e-4) {
        return 1.0;
    }
    let r = alpha_abs.abs() / collapse;
    let psi = if r.is_finite() { clampf(r, 0.0, 1.0) } else { 0.0 };
    let one = 1.0 - psi;
    // The denominator is at least 1/3 on [0, 1], so this never divides by zero.
    let pneumatic = one * one * one / (1.0 - psi + psi * psi / 3.0);
    w + (1.0 - w) * pneumatic
}

// ── The front limit ──
//
// Measured on four real race-sim logs: the aligning model's trail alone can't
// say where the limit is. Its force peaks at a quarter to a half of the
// full-slide angle and then flattens, so at a high Weight at Full Slide (70%)
// the wheel is no lighter past the grip peak than at it, and at a low one (30%)
// it peaks at ~2.5° dry with only ~70% of the grip in use. The limit cue
// measures each tyre's slip against where ITS learned curve reaches 95% grip
// (`PEAK_FRAC` × the learned full-slide angle at its load) instead.

/// How far past its onset the limit cue takes to come fully in, and the
/// tyre-limit scrub to reach full strength, as a share of the peak-grip angle.
pub const LIMIT_SPAN: f32 = 0.4;
/// Below this much load on the two fronts together there is no limit to speak
/// of (both wheels light or in the air over a kerb).
const LIMIT_MIN_LOAD_N: f32 = 500.0;

/// A tyre's slip angle `alpha_abs` (rad) as a share of the slip angle at which
/// it reaches its peak grip, for a full-slide angle of `collapse_deg`: 1 = at
/// the limit, more = past it on the plateau.
pub fn limit_ratio(alpha_abs: f32, collapse_deg: f32) -> f32 {
    let peak = PEAK_FRAC * collapse_deg.to_radians();
    if !(peak > 1e-4) {
        return 0.0;
    }
    let r = alpha_abs.abs() / peak;
    if r.is_finite() { r } else { 0.0 }
}

/// The share of a tyre's force the limit cue leaves at `ratio`: whole below
/// `onset`, easing down by `depth` over the next `LIMIT_SPAN`, then held there.
/// Held rather than falling further because the game's tyre is flat past its
/// peak — there is no more grip to lose, and the wheel says so.
pub fn limit_drop(ratio: f32, onset: f32, depth: f32) -> f32 {
    1.0 - clampf(depth, 0.0, 1.0) * smoothstep(onset, onset + LIMIT_SPAN, ratio)
}

/// The front axle's limit ratio, each tyre weighted by the load it carries —
/// the loaded outside tyre does the steering, the light inside one can sit at a
/// big slip angle doing almost nothing. `collapse_deg` per tyre, FL FR.
pub fn front_limit(t: &FfbTelemetry, collapse_deg: [f32; 2]) -> f32 {
    let (mut num, mut den) = (0.0f32, 0.0f32);
    for i in 0..2 {
        let fz = t.front_vert_forces[i];
        let r = limit_ratio(t.front_slip_angles[i], collapse_deg[i]);
        if fz.is_finite() && fz > 0.0 {
            num += fz * r;
            den += fz;
        }
    }
    if den > LIMIT_MIN_LOAD_N { num / den } else { 0.0 }
}

// ── Soft clip ──

/// Odd and continuous, with a continuous slope: the identity up to the knee at
/// `1 − amount`, then a tanh that eases the rest into the remaining headroom, so
/// a peak keeps its shape instead of being flattened at ±1. `amount` 0 is the
/// original hard clamp, so turning the feature off changes nothing.
pub fn soft_clip(x: f32, amount: f32) -> f32 {
    let a = clampf(amount, 0.0, 0.9);
    if a <= 1e-4 {
        return clampf(x, -1.0, 1.0);
    }
    let knee = 1.0 - a;
    let m = x.abs();
    if m <= knee {
        return x;
    }
    signf(x) * (knee + a * ((m - knee) / a).tanh())
}

// ── Min Force ──

/// Width (full scale) over which the Min Force lift fades in from zero.
pub const MIN_FORCE_RAMP: f32 = 0.02;

/// Lift small forces past a wheel's deadzone WITHOUT a step at centre.
///
/// At and above `MIN_FORCE_RAMP` this is the original `sign·(mf + (1 − mf)|x|)`.
/// Below it the lift fades in linearly from zero, so a force crossing centre
/// passes through 0. The original zeroed everything under 0.003 and jumped
/// straight to ±mf above it — a 2·mf notch every time the force crossed centre,
/// on exactly the belt and gear wheels the setting exists for.
pub fn min_force_lift(x: f32, mf: f32) -> f32 {
    let mf = clampf(mf, 0.0, 0.9);
    if mf <= 1e-4 {
        return x;
    }
    let mag = x.abs();
    let lifted = mf + (1.0 - mf) * mag;
    let out = if mag >= MIN_FORCE_RAMP { lifted } else { lifted * (mag / MIN_FORCE_RAMP) };
    signf(x) * out
}

// ── Software oscillators ──

/// A sine whose phase is carried from tick to tick, so a pitch change bends the
/// wave instead of restarting it (a restart is a step in the force).
#[derive(Clone, Copy, Default)]
pub struct Osc {
    /// Position in the current cycle, 0..1.
    phase: f32,
}

impl Osc {
    /// Advance by one tick of `dt` seconds at `hz` and return the new sample.
    pub fn sine(&mut self, hz: f32, dt: f32) -> f32 {
        let step = hz * dt;
        let step = if step.is_finite() { step.max(0.0) } else { 0.0 };
        self.phase = (self.phase + step).fract();
        (TAU * self.phase).sin()
    }

    pub fn reset(&mut self) {
        self.phase = 0.0;
    }
}

/// The rumble cues the software renderer voices separately, in this order.
pub const CUE_LOCKUP: usize = 0;
pub const CUE_REAR_LOCK: usize = 1;
pub const CUE_SPIN: usize = 2;
pub const CUE_SCRUB: usize = 3;
pub const CUES: usize = 4;

/// Highest pitch rendered, as a fraction of the output rate. 0.4 keeps at least
/// 2.5 samples per cycle; above that the "sine" is a few coarse steps.
pub const MAX_PITCH_FRAC: f32 = 0.4;

/// Lockup, rear lockup, wheelspin and front scrub, each on its own oscillator.
/// The DirectInput sine can only play one pitch for all of them, latched when a
/// rumble starts, so simultaneous cues merged into one averaged pitch and the
/// severity glide never played.
#[derive(Clone, Copy, Default)]
pub struct SoftRumble {
    osc: [Osc; CUES],
    /// Each cue's smoothed amplitude.
    level: [f32; CUES],
    /// Each cue's pitch on the last tick, for the gauge.
    hz: [f32; CUES],
}

impl SoftRumble {
    /// Advance one tick and return the summed vibration (full-scale units).
    /// `amps` are the per-cue target amplitudes, already scaled by strength and
    /// speed; `hz` their pitches; `alpha` the envelope smoother's step (the
    /// engine's rumble time constant through `ema_alpha`). The levels are limited
    /// to a sum of 1, the same limit the device path puts on its one magnitude.
    pub fn render(&mut self, amps: [f32; CUES], hz: [f32; CUES], alpha: f32, dt: f32) -> f32 {
        let max_hz = if dt > 1e-6 { MAX_PITCH_FRAC / dt } else { 0.0 };
        let mut total = 0.0f32;
        for i in 0..CUES {
            let target = if amps[i].is_finite() { clampf(amps[i], 0.0, 1.0) } else { 0.0 };
            self.level[i] += alpha * (target - self.level[i]);
            total += self.level[i];
        }
        let norm = if total > 1.0 { 1.0 / total } else { 1.0 };
        let mut out = 0.0f32;
        for i in 0..CUES {
            let f = if hz[i].is_finite() { clampf(hz[i], 0.0, max_hz) } else { 0.0 };
            self.hz[i] = f;
            out += self.level[i] * norm * self.osc[i].sine(f, dt);
        }
        out
    }

    /// Summed envelope, 0..1 — what the gauge shows as the rumble level.
    pub fn level(&self) -> f32 {
        clampf(self.level.iter().sum::<f32>(), 0.0, 1.0)
    }

    /// Pitch of the strongest cue right now, for the gauge.
    pub fn dominant_hz(&self) -> f32 {
        let mut best = 0usize;
        for i in 1..CUES {
            if self.level[i] > self.level[best] {
                best = i;
            }
        }
        self.hz[best]
    }

    pub fn reset(&mut self) {
        *self = SoftRumble::default();
    }
}

// ── Building blocks for the road, kerb and event effects ──

/// `0` below `lo`, `1` above `hi`, a smooth S between.
pub fn smoothstep(lo: f32, hi: f32, x: f32) -> f32 {
    let t = if hi > lo { clampf((x - lo) / (hi - lo), 0.0, 1.0) } else if x >= hi { 1.0 } else { 0.0 };
    t * t * (3.0 - 2.0 * t)
}

/// A sine squared off towards a square wave but kept smooth: the "thump" of a
/// kerb ridge rather than a pure hum. Peaks at ±1.
pub fn rounded_square(sine: f32) -> f32 {
    const K: f32 = 3.0;
    (K * sine).tanh() / K.tanh()
}

/// Exponential follower with separate attack and release time constants (s), so
/// an effect can bite on the first tick of a kerb and fade over the next few.
#[derive(Clone, Copy, Default)]
pub struct Envelope {
    level: f32,
}

impl Envelope {
    pub fn step(&mut self, target: f32, dt: f32, attack: f32, release: f32) -> f32 {
        let tau = if target > self.level { attack } else { release };
        let a = if tau > 1e-5 { 1.0 - (-dt / tau).exp() } else { 1.0 };
        self.level += a * (target - self.level);
        self.level
    }
}

/// Band-limited noise: a fresh random level `hz` times a second, eased between
/// with a smoothstep so it never steps. Bounded to ±1, and its rate does not
/// depend on the output rate. Gravel, not a tone.
#[derive(Clone, Copy)]
pub struct ValueNoise {
    seed: u32,
    phase: f32,
    from: f32,
    to: f32,
}

impl Default for ValueNoise {
    fn default() -> Self {
        ValueNoise { seed: 0x9E37_79B9, phase: 0.0, from: 0.0, to: 0.0 }
    }
}

impl ValueNoise {
    fn next_random(&mut self) -> f32 {
        // xorshift32 — deterministic, no allocation, fine for a texture.
        let mut x = self.seed;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.seed = x;
        (x as f32 / u32::MAX as f32) * 2.0 - 1.0
    }

    pub fn step(&mut self, hz: f32, dt: f32) -> f32 {
        let step = hz * dt;
        self.phase += if step.is_finite() { step.max(0.0) } else { 0.0 };
        while self.phase >= 1.0 {
            self.phase -= 1.0;
            self.from = self.to;
            self.to = self.next_random();
        }
        let u = self.phase * self.phase * (3.0 - 2.0 * self.phase);
        self.from + (self.to - self.from) * u
    }
}

/// A decaying sine burst — a jolt. Starts at phase 0 (so the force does not
/// step) and dies away with time constant `tau`.
#[derive(Clone, Copy, Default)]
pub struct Pulse {
    osc: Osc,
    amp: f32,
    hz: f32,
    tau: f32,
    t: f32,
}

impl Pulse {
    /// Start a burst. A weaker trigger never cuts short a stronger one still
    /// ringing.
    pub fn trigger(&mut self, amp: f32, hz: f32, tau: f32) {
        if amp > self.current() {
            *self = Pulse { osc: Osc::default(), amp, hz, tau: tau.max(1e-3), t: 0.0 };
        }
    }

    fn current(&self) -> f32 {
        if self.amp <= 0.0 { 0.0 } else { self.amp * (-self.t / self.tau).exp() }
    }

    pub fn step(&mut self, dt: f32) -> f32 {
        if self.amp <= 0.0 {
            return 0.0;
        }
        self.t += dt;
        let env = self.current();
        if env < 1e-4 {
            self.amp = 0.0;
            return 0.0;
        }
        env * self.osc.sine(self.hz, dt)
    }
}

// ── Surfaces ──

/// Rumble strip (1) and ridged kerb (11).
pub fn is_kerb(surface: u8) -> bool {
    surface == 1 || surface == 11
}

/// How an off-track surface feels: relative strength and its texture's rate
/// (Hz). `None` for tarmac, water and the kerbs (which have their own effect).
pub fn surface_texture(surface: u8) -> Option<(f32, f32)> {
    match surface {
        2 => Some((0.25, 30.0)), // concrete: fine and faint
        3 => Some((0.70, 22.0)), // rock
        4 => Some((1.00, 28.0)), // gravel: the coarsest
        5 => Some((0.60, 14.0)), // mud: slow and heavy
        6 => Some((0.80, 18.0)), // sand
        7 => Some((0.50, 12.0)), // grass: a soft, low rumble
        9 => Some((0.60, 35.0)), // cobblestone
        10 => Some((0.30, 45.0)), // metal
        _ => None,
    }
}

// ── Road & kerbs + events: everything mixed in after the smoother ──

/// Ridge spacing (m) the kerb rumble's pitch tracks: speed / spacing.
const KERB_SPACING_M: f32 = 1.4;
/// ABS: the worse front tyre's braking slip ratio where the cue starts, and the
/// further slip over which it grows to full. First guesses awaiting a drive —
/// the tyre log's `brake`/`abs`/`slip` are what calibrate them.
const ABS_SLIP_ON: f32 = 0.04;
const ABS_SLIP_SPAN: f32 = 0.04;
/// The ABS pump's pulse rate (Hz).
const ABS_HZ: f32 = 15.0;
/// Rolling circumference of an 18-inch F1 front tyre, 720 mm across (m): a
/// damaged tyre thumps once per revolution.
const TYRE_CIRC_M: f32 = 2.262;
/// The share of a revolution the damaged-tyre thump lasts.
const DMG_BUMP_W: f32 = 0.25;

/// The road-and-kerb and event effects. One `step` per output tick returns their
/// summed force, in full-scale units before Overall Strength. Each effect only
/// runs, and only holds state, while its toggle is on — so switching one back
/// on mid-stint can never fire it from a value remembered from before.
#[derive(Clone, Copy, Default)]
pub struct RoadEvents {
    kerb_osc: Osc,
    kerb_env: Envelope,
    surf_noise: ValueNoise,
    surf_env: Envelope,
    shift: Pulse,
    prev_gear: Option<i8>,
    /// Cooldowns: seconds until the effect may fire again. They count DOWN, so
    /// a freshly reset effect (0) is ready at once rather than deaf for its
    /// first cooldown.
    shift_cool: f32,
    abs_osc: Osc,
    abs_env: Envelope,
    /// Each front wheel's place in its revolution (0..1, FL FR) and its thump's
    /// envelope.
    dmg_phase: [f32; 2],
    dmg_env: [Envelope; 2],
}

impl RoadEvents {
    pub fn reset(&mut self) {
        *self = RoadEvents::default();
    }

    pub fn any_on(c: &FfbSettings) -> bool {
        c.kerb_on || c.surface_on || c.shift_on || c.abs_on || c.tyre_damage_on
    }

    pub fn step(&mut self, t: &FfbTelemetry, c: &FfbSettings, dt: f32) -> f32 {
        let max_hz = if dt > 1e-6 { MAX_PITCH_FRAC / dt } else { 0.0 };
        let speed = t.speed_kmh;
        let surf = t.disc.surface;
        let mut out = 0.0f32;

        // Kerbs: a ridge rumble whose pitch rises with speed, strongest with a
        // front wheel on it (a rear on its own is felt through the chassis, less).
        if c.kerb_on {
            let front = is_kerb(surf[2]) || is_kerb(surf[3]);
            let rear = is_kerb(surf[0]) || is_kerb(surf[1]);
            let on = if front { 1.0 } else if rear { 0.5 } else { 0.0 };
            let target = c.kerb_strength * 0.35 * on * smoothstep(15.0, 60.0, speed);
            let level = self.kerb_env.step(target, dt, 0.008, 0.06);
            let hz = clampf(speed / 3.6 / KERB_SPACING_M, 12.0, max_hz.max(12.0));
            out += level * rounded_square(self.kerb_osc.sine(hz, dt));
        } else {
            self.kerb_osc.reset();
            self.kerb_env = Envelope::default();
        }

        // Off-track: each surface's own texture, from the roughest wheel — the
        // fronts count fully, the rears at 0.6.
        if c.surface_on {
            let mut best = (0.0f32, 0.0f32);
            for (w, &s) in surf.iter().enumerate() {
                if let Some((gain, hz)) = surface_texture(s) {
                    let g = gain * if w >= 2 { 1.0 } else { 0.6 };
                    if g > best.0 {
                        best = (g, hz);
                    }
                }
            }
            let target = c.surface_strength * 0.3 * best.0 * smoothstep(3.0, 50.0, speed);
            let level = self.surf_env.step(target, dt, 0.03, 0.12);
            let hz = best.1.max(8.0) * (0.6 + 0.6 * smoothstep(0.0, 150.0, speed));
            out += level * self.surf_noise.step(hz.min(max_hz.max(8.0)), dt);
        } else {
            self.surf_env = Envelope::default();
        }

        // Gear shifts: a short burst on each change between forward gears, a
        // little firmer on a downshift. Never on the first tick after (re)arming —
        // there is no previous gear to have shifted from.
        self.shift_cool = (self.shift_cool - dt).max(0.0);
        if c.shift_on {
            let g = t.disc.gear;
            if let Some(prev) = self.prev_gear {
                if g != prev && g >= 1 && prev >= 1 && speed > 5.0 && self.shift_cool <= 0.0 {
                    let amp = c.shift_strength * 0.35 * if g < prev { 1.25 } else { 1.0 };
                    self.shift.trigger(amp, 28.0f32.min(max_hz.max(1.0)), 0.03);
                    self.shift_cool = 0.08;
                }
            }
            self.prev_gear = Some(g);
            out += self.shift.step(dt);
        } else {
            self.prev_gear = None;
            self.shift = Pulse::default();
        }

        // ABS: the pump's pulse while it is working — ABS on, braking, and the
        // worse front tyre past the slip ABS holds it at. The game does not say
        // when ABS intervenes, so slip is the stand-in.
        if c.abs_on {
            let slip = (-t.slip_ratios[2]).max(-t.slip_ratios[3]);
            let working = t.disc.abs && t.brake > 0.25 && speed > 30.0;
            let target = if working {
                c.abs_strength * 0.25 * smoothstep(ABS_SLIP_ON, ABS_SLIP_ON + ABS_SLIP_SPAN, slip)
            } else {
                0.0
            };
            let level = self.abs_env.step(target, dt, 0.01, 0.05);
            out += level * rounded_square(self.abs_osc.sine(ABS_HZ.min(max_hz.max(1.0)), dt));
        } else {
            self.abs_osc.reset();
            self.abs_env = Envelope::default();
        }

        // A damaged front tyre: one thump per revolution of THAT wheel, so its
        // rate follows the wheel's own speed. Zero-mean over a revolution (the
        // bump less its own average), so it never pulls the wheel to one side;
        // left and right push opposite ways, as they would through the rack.
        if c.tyre_damage_on {
            let fade = smoothstep(10.0, 25.0, speed);
            for w in 0..2 {
                let damage = smoothstep(5.0, 50.0, t.disc.tyre_damage[w] as f32);
                let target = c.tyre_damage_strength * 0.3 * damage * fade;
                let level = self.dmg_env[w].step(target, dt, 0.2, 0.2);
                let hz = (t.front_wheel_speeds[w].abs() / TYRE_CIRC_M).min(max_hz);
                let step = hz * dt;
                self.dmg_phase[w] = (self.dmg_phase[w] + if step.is_finite() { step } else { 0.0 }).fract();
                let p = self.dmg_phase[w];
                let bump = if p < DMG_BUMP_W { 0.5 - 0.5 * (TAU * p / DMG_BUMP_W).cos() } else { 0.0 };
                let side = if w == 0 { 1.0 } else { -1.0 };
                out += side * level * (bump - 0.5 * DMG_BUMP_W);
            }
        } else {
            self.dmg_phase = [0.0; 2];
            self.dmg_env = [Envelope::default(); 2];
        }

        out
    }
}

// ── Coaching: the brake-marker tick ──

/// The longest step between two ticks' lap distances (m) that is still driving
/// past a mark. Anything longer is a jump — a flashback, a reset — not a pass.
const MARK_MAX_STEP_M: f32 = 30.0;

/// The most marks a lap can carry — far more brake points than any circuit has.
const MAX_MARKS: usize = 64;

/// Brake points as they arrive from the page, made safe to walk every tick:
/// finite fractions of the lap in [0, 1), sorted, no duplicates, at most
/// `MAX_MARKS`.
pub fn sanitize_marks(mut v: Vec<f32>) -> Vec<f32> {
    v.retain(|m| m.is_finite() && (0.0..1.0).contains(m));
    v.sort_by(|a, b| a.total_cmp(b));
    v.dedup();
    v.truncate(MAX_MARKS);
    v
}

/// A short tap in the wheel as the car passes each of the coach's brake points
/// (`set_ffb_marks`, fractions of the lap). Only the previous tick's distance
/// is remembered, so a flashback re-arms every mark it rewinds past and a
/// forward jump fires none.
#[derive(Clone, Copy, Default)]
pub struct BrakeMarker {
    prev: Option<f32>,
    tick: Pulse,
}

impl BrakeMarker {
    pub fn reset(&mut self) {
        *self = BrakeMarker::default();
    }

    pub fn step(&mut self, c: &FfbSettings, lap_dist: f32, track_len: f32, in_pit: bool, marks: &[f32], dt: f32) -> f32 {
        if !c.brake_tick_on {
            self.reset();
            return 0.0;
        }
        let max_hz = if dt > 1e-6 { MAX_PITCH_FRAC / dt } else { 0.0 };
        if let Some(prev) = self.prev {
            if !in_pit && track_len > 100.0 {
                // Across the line, the distance starts again from zero.
                let wrapped = prev > track_len - MARK_MAX_STEP_M && lap_dist < MARK_MAX_STEP_M;
                let d = if wrapped { lap_dist + track_len } else { lap_dist };
                if d > prev && d - prev < MARK_MAX_STEP_M {
                    let passed = |x: f32| x > prev && x <= d;
                    if marks.iter().any(|&m| passed(m * track_len) || passed(m * track_len + track_len)) {
                        self.tick.trigger(c.brake_tick_strength * 0.25, 30.0f32.min(max_hz.max(1.0)), 0.02);
                    }
                }
            }
        }
        self.prev = Some(lap_dist);
        self.tick.step(dt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEG: f32 = std::f32::consts::PI / 180.0;

    #[test]
    fn trail_is_whole_at_zero_slip_and_mechanical_at_full_slide() {
        let c = 10.0 * DEG;
        assert!((trail_factor(0.0, c, 0.5) - 1.0).abs() < 1e-6);
        assert!((trail_factor(c, c, 0.5) - 0.5).abs() < 1e-6);
        assert!((trail_factor(3.0 * c, c, 0.5) - 0.5).abs() < 1e-6, "past the collapse it stays mechanical");
        assert!((trail_factor(c, c, 0.3) - 0.3).abs() < 1e-6);
        // Slip angle's sign does not matter — trail is about how far, not which way.
        assert_eq!(trail_factor(-0.05, c, 0.5), trail_factor(0.05, c, 0.5));
        // Degenerate inputs fall back to "no lightening", never NaN.
        assert_eq!(trail_factor(0.1, 0.0, 0.5), 1.0);
        assert!(trail_factor(f32::NAN, c, 0.5).is_finite());
    }

    #[test]
    fn trail_falls_monotonically_and_smoothly() {
        let c = 10.0 * DEG;
        let mut prev = trail_factor(0.0, c, 0.5);
        let mut a = 0.0f32;
        while a <= 12.0 * DEG {
            a += 0.01 * DEG;
            let t = trail_factor(a, c, 0.5);
            assert!(t <= prev + 1e-6, "rose at {a}: {prev} -> {t}");
            assert!(prev - t < 0.003, "jumped at {a}: {prev} -> {t}");
            prev = t;
        }
        // Most of the lightening happens early: half way to the collapse angle
        // the pneumatic share is already down to about a fifth.
        let half = (trail_factor(0.5 * c, c, 0.0) - 0.214).abs();
        assert!(half < 0.01, "brush-model shape off by {half}");
    }

    #[test]
    fn the_limit_ratio_is_one_where_the_tyre_reaches_its_peak_grip() {
        // An 8.5° full-slide angle peaks at 0.6316 × 8.5 = 5.37°.
        assert!((limit_ratio(5.3686 * DEG, 8.5) - 1.0).abs() < 1e-3);
        assert!((limit_ratio(-5.3686 * DEG, 8.5) - 1.0).abs() < 1e-3, "sign doesn't matter");
        assert_eq!(limit_ratio(0.0, 8.5), 0.0);
        // Degenerate inputs read as "nowhere near the limit", never NaN.
        assert_eq!(limit_ratio(0.1, 0.0), 0.0);
        assert_eq!(limit_ratio(f32::NAN, 8.5), 0.0);
    }

    #[test]
    fn the_limit_drop_comes_in_past_its_onset_and_holds() {
        assert_eq!(limit_drop(0.5, 0.9, 0.25), 1.0);
        assert_eq!(limit_drop(0.9, 0.9, 0.25), 1.0);
        assert!((limit_drop(0.9 + LIMIT_SPAN, 0.9, 0.25) - 0.75).abs() < 1e-6);
        assert!((limit_drop(3.0, 0.9, 0.25) - 0.75).abs() < 1e-6, "held on the plateau");
        // Monotone and smooth on the way in.
        let mut prev = 1.0f32;
        let mut r = 0.0f32;
        while r < 2.0 {
            let d = limit_drop(r, 0.9, 0.25);
            assert!(d <= prev + 1e-6 && prev - d < 0.002, "at {r}: {prev} -> {d}");
            prev = d;
            r += 0.001;
        }
        assert_eq!(limit_drop(2.0, 0.9, 0.0), 1.0, "no depth, no drop");
    }

    #[test]
    fn the_front_limit_follows_the_loaded_tyre() {
        let mut t = FfbTelemetry::default();
        // Outside tyre at its peak with 6000 N, inside one far past it with 1000 N.
        t.front_slip_angles = [5.3686 * DEG, 10.0 * DEG];
        t.front_vert_forces = [6000.0, 1000.0];
        let l = front_limit(&t, [8.5, 8.5]);
        let inside = limit_ratio(10.0 * DEG, 8.5);
        assert!((l - (6000.0 + 1000.0 * inside) / 7000.0).abs() < 1e-3, "{l}");
        assert!(l < 1.2, "the light inside tyre doesn't drag it past the limit: {l}");
        // Both wheels unloaded (airborne over a kerb): no reading.
        t.front_vert_forces = [100.0, 0.0];
        assert_eq!(front_limit(&t, [8.5, 8.5]), 0.0);
    }

    #[test]
    fn soft_clip_is_the_identity_below_the_knee_and_smooth_at_it() {
        assert_eq!(soft_clip(0.5, 0.25), 0.5);
        assert_eq!(soft_clip(-0.75, 0.25), -0.75);
        let knee = 0.75f32;
        let e = 1e-3f32;
        let below = (soft_clip(knee, 0.25) - soft_clip(knee - e, 0.25)) / e;
        let above = (soft_clip(knee + e, 0.25) - soft_clip(knee, 0.25)) / e;
        assert!((below - 1.0).abs() < 0.01 && (above - 1.0).abs() < 0.01, "slope {below} / {above}");
        // Off is exactly the old hard clamp.
        assert_eq!(soft_clip(1.7, 0.0), 1.0);
        assert_eq!(soft_clip(-1.7, 0.0), -1.0);
        assert_eq!(soft_clip(0.3, 0.0), 0.3);
    }

    #[test]
    fn soft_clip_is_odd_monotone_and_bounded() {
        let mut prev = -1.0f32;
        let mut x = -3.0f32;
        while x <= 3.0 {
            let y = soft_clip(x, 0.3);
            assert!(y.abs() <= 1.0, "{x} -> {y}");
            assert!((y + soft_clip(-x, 0.3)).abs() < 1e-6, "not odd at {x}");
            assert!(y >= prev - 1e-6, "not monotone at {x}");
            prev = y;
            x += 0.001;
        }
        // A peak keeps its shape: 1.0 and 1.3 come out distinguishable, where
        // the hard clamp makes them both 1.0.
        assert!(soft_clip(1.3, 0.3) - soft_clip(1.0, 0.3) > 0.05);
    }

    #[test]
    fn min_force_passes_through_zero_without_a_step() {
        let mf = 0.1f32;
        let step = 1e-4f32;
        // Steepest at the top of the ramp: d/dm[(mf + (1 − mf)m)·m/R] at m = R.
        // Finite — the old mapping's slope at its 0.003 threshold was infinite.
        let slope_bound = (mf + 2.0 * (1.0 - mf) * MIN_FORCE_RAMP) / MIN_FORCE_RAMP * step * 1.01;
        let mut x = -0.05f32;
        let mut prev = min_force_lift(x, mf);
        while x < 0.05 {
            x += step;
            let y = min_force_lift(x, mf);
            assert!((y - prev).abs() <= slope_bound, "step at {x}: {prev} -> {y}");
            prev = y;
        }
        assert_eq!(min_force_lift(0.0, mf), 0.0);
        // Unchanged from the original formula from the ramp up.
        for x in [MIN_FORCE_RAMP, 0.1, 0.5, 1.0, -0.3] {
            let old = signf(x) * (mf + (1.0 - mf) * x.abs());
            assert!((min_force_lift(x, mf) - old).abs() < 1e-6, "{x}");
        }
        // Off is a pass-through.
        assert_eq!(min_force_lift(0.0123, 0.0), 0.0123);
    }

    #[test]
    fn an_oscillator_bends_its_pitch_instead_of_restarting() {
        let dt = 1.0 / 360.0;
        let mut o = Osc::default();
        let mut prev = 0.0f32;
        let mut worst = 0.0f32;
        for i in 0..720 {
            let hz = if i < 360 { 28.0 } else { 45.0 };
            let y = o.sine(hz, dt);
            if i > 0 {
                worst = worst.max((y - prev).abs());
            }
            prev = y;
        }
        // A sine at 45 Hz moves at most 2π·45·dt per sample; a restart (a jump
        // back to phase 0) could move twice the amplitude.
        assert!(worst <= TAU * 45.0 * dt * 1.01, "largest sample step {worst}");
    }

    #[test]
    fn software_rumble_is_silent_with_nothing_to_play() {
        let mut r = SoftRumble::default();
        for _ in 0..200 {
            assert_eq!(r.render([0.0; CUES], [28.0, 22.0, 10.0, 45.0], 0.3, 1.0 / 200.0), 0.0);
        }
        assert_eq!(r.level(), 0.0);
    }

    #[test]
    fn software_rumble_keeps_each_cue_on_its_own_pitch_and_within_full_scale() {
        let dt = 1.0 / 360.0;
        // Every cue flat out: the levels are normalised to a sum of 1.
        let mut r = SoftRumble::default();
        for _ in 0..720 {
            let y = r.render([1.0; CUES], [28.0, 22.0, 10.0, 45.0], 1.0, dt);
            assert!(y.abs() <= 1.0 + 1e-5, "{y}");
        }
        // One cue alone plays at its own pitch: count rising zero crossings
        // over one second.
        let mut r = SoftRumble::default();
        let (mut prev, mut rises) = (0.0f32, 0);
        for i in 0..360 {
            let y = r.render([0.0, 0.0, 0.0, 0.8], [28.0, 22.0, 10.0, 45.0], 1.0, dt);
            if i > 0 && prev < 0.0 && y >= 0.0 {
                rises += 1;
            }
            prev = y;
        }
        assert!((44..=46).contains(&rises), "{rises} cycles in a second at 45 Hz");
        assert!((r.dominant_hz() - 45.0).abs() < 1e-3);
        // A pitch above the output rate's limit is held at it.
        let mut r = SoftRumble::default();
        r.render([0.5, 0.0, 0.0, 0.0], [500.0, 0.0, 0.0, 0.0], 1.0, 1.0 / 200.0);
        assert!((r.dominant_hz() - 80.0).abs() < 1e-3);
    }

    // ── Road & kerbs and events ──

    const DT: f32 = 1.0 / 360.0;

    fn moving(speed: f32) -> FfbTelemetry {
        FfbTelemetry { speed_kmh: speed, ..Default::default() }
    }

    /// Run `ticks` of `RoadEvents::step` on a fixed input; (min, max, rising zero
    /// crossings) of the output.
    fn play(r: &mut RoadEvents, t: &FfbTelemetry, c: &FfbSettings, ticks: usize) -> (f32, f32, usize) {
        let (mut lo, mut hi, mut rises, mut prev) = (0.0f32, 0.0f32, 0usize, 0.0f32);
        for _ in 0..ticks {
            let y = r.step(t, c, DT);
            assert!(y.is_finite() && y.abs() <= 1.0, "{y}");
            lo = lo.min(y);
            hi = hi.max(y);
            if prev < 0.0 && y >= 0.0 {
                rises += 1;
            }
            prev = y;
        }
        (lo, hi, rises)
    }

    #[test]
    fn building_blocks_behave() {
        assert_eq!((smoothstep(0.0, 1.0, -1.0), smoothstep(0.0, 1.0, 2.0)), (0.0, 1.0));
        assert!((smoothstep(0.0, 1.0, 0.5) - 0.5).abs() < 1e-6);
        assert!((rounded_square(1.0) - 1.0).abs() < 1e-6 && (rounded_square(-1.0) + 1.0).abs() < 1e-6);
        // Noise stays in ±1 and actually moves.
        let mut n = ValueNoise::default();
        let (mut lo, mut hi) = (0.0f32, 0.0f32);
        for _ in 0..3600 {
            let v = n.step(28.0, DT);
            assert!(v.abs() <= 1.0);
            lo = lo.min(v);
            hi = hi.max(v);
        }
        assert!(hi - lo > 1.0);
        // A pulse dies away completely and then stays silent.
        let mut p = Pulse::default();
        p.trigger(0.5, 20.0, 0.03);
        let first: f32 = (0..20).map(|_| p.step(DT).abs()).fold(0.0, f32::max);
        assert!(first > 0.2);
        for _ in 0..720 {
            p.step(DT);
        }
        assert_eq!(p.step(DT), 0.0);
    }

    #[test]
    fn nothing_plays_with_every_toggle_off() {
        let c = FfbSettings::default();
        assert!(!RoadEvents::any_on(&c));
        let mut t = moving(150.0);
        t.disc.surface = [1, 1, 1, 1];
        let (lo, hi, _) = play(&mut RoadEvents::default(), &t, &c, 360);
        assert_eq!((lo, hi), (0.0, 0.0));
    }

    #[test]
    fn a_kerb_rumbles_at_a_pitch_that_follows_speed() {
        let c = FfbSettings { kerb_on: true, ..FfbSettings::default() };
        let mut t = moving(150.0);
        t.disc.surface = [0, 0, 1, 0]; // left front on the kerb
        let (lo, hi, rises) = play(&mut RoadEvents::default(), &t, &c, 360);
        assert!(hi > 0.1 && lo < -0.1, "{lo}..{hi}");
        // 150 km/h over 1.4 m ridges is ~30 Hz.
        assert!((28..=32).contains(&rises), "{rises} Hz");
        // Faster is higher.
        let (_, _, fast) = play(&mut RoadEvents::default(), &FfbTelemetry { speed_kmh: 250.0, ..t }, &c, 360);
        assert!(fast > rises + 10, "{fast} vs {rises}");
        // Crawling over it, or on tarmac, is silent.
        let (lo, hi, _) = play(&mut RoadEvents::default(), &FfbTelemetry { speed_kmh: 10.0, ..t }, &c, 360);
        assert!(hi.max(-lo) < 1e-3);
        let (lo, hi, _) = play(&mut RoadEvents::default(), &moving(150.0), &c, 360);
        assert_eq!((lo, hi), (0.0, 0.0));
    }

    #[test]
    fn off_track_surfaces_have_a_texture_and_tarmac_has_none() {
        let c = FfbSettings { surface_on: true, ..FfbSettings::default() };
        let mut t = moving(100.0);
        t.disc.surface = [4, 4, 4, 4]; // gravel
        let (lo, hi, _) = play(&mut RoadEvents::default(), &t, &c, 720);
        assert!(hi - lo > 0.1, "{lo}..{hi}");
        t.disc.surface = [7, 7, 7, 7]; // grass: softer than gravel
        let (glo, ghi, _) = play(&mut RoadEvents::default(), &t, &c, 720);
        assert!(ghi - glo < hi - lo);
        let (lo, hi, _) = play(&mut RoadEvents::default(), &moving(100.0), &c, 720);
        assert_eq!((lo, hi), (0.0, 0.0));
    }

    #[test]
    fn a_gear_change_pulses_but_not_on_the_first_tick_or_into_neutral() {
        let c = FfbSettings { shift_on: true, ..FfbSettings::default() };
        let mut r = RoadEvents::default();
        let mut t = moving(150.0);
        t.disc.gear = 4;
        // First tick: no gear to have shifted from.
        let (lo, hi, _) = play(&mut r, &t, &c, 60);
        assert_eq!((lo, hi), (0.0, 0.0));
        t.disc.gear = 5;
        let (lo, hi, _) = play(&mut r, &t, &c, 60);
        assert!(hi.max(-lo) > 0.05, "no shift pulse");
        // Into neutral and back out: not a shift.
        t.disc.gear = 0;
        play(&mut r, &t, &c, 60);
        t.disc.gear = 5;
        let (lo, hi, _) = play(&mut r, &t, &c, 60);
        assert!(hi.max(-lo) < 1e-3);
    }

    /// Braking with ABS on, the front tyres at `slip` (a negative ratio).
    fn braking(slip: f32, abs: bool) -> FfbTelemetry {
        let mut t = moving(180.0);
        t.brake = 0.9;
        t.slip_ratios = [0.0, 0.0, slip, slip * 0.5];
        t.disc.abs = abs;
        t
    }

    #[test]
    fn the_abs_pulse_plays_only_when_abs_is_working() {
        let c = FfbSettings { abs_on: true, ..FfbSettings::default() };
        let (lo, hi, rises) = play(&mut RoadEvents::default(), &braking(-0.10, true), &c, 360);
        assert!(hi > 0.05 && lo < -0.05, "{lo}..{hi}");
        assert!((14..=16).contains(&rises), "{rises} pulses in a second");
        assert!(hi <= 0.25 * c.abs_strength + 1e-6, "{hi}");
        // ABS off, light slip, off the brake, crawling, or the effect off: silent.
        let quiet = |t: &FfbTelemetry, c: &FfbSettings| {
            let (lo, hi, _) = play(&mut RoadEvents::default(), t, c, 360);
            hi.max(-lo)
        };
        assert_eq!(quiet(&braking(-0.10, false), &c), 0.0);
        assert_eq!(quiet(&braking(-0.03, true), &c), 0.0);
        assert_eq!(quiet(&FfbTelemetry { brake: 0.1, ..braking(-0.10, true) }, &c), 0.0);
        assert_eq!(quiet(&FfbTelemetry { speed_kmh: 20.0, ..braking(-0.10, true) }, &c), 0.0);
        assert_eq!(quiet(&braking(-0.10, true), &FfbSettings::default()), 0.0);
    }

    #[test]
    fn a_damaged_tyre_thumps_once_a_revolution_with_no_pull() {
        let c = FfbSettings { tyre_damage_on: true, ..FfbSettings::default() };
        let mut t = moving(162.9);
        t.front_wheel_speeds = [45.24, 45.24]; // 20 revolutions a second
        t.disc.tyre_damage = [60, 0];
        let mut r = RoadEvents::default();
        play(&mut r, &t, &c, 720); // let the envelope settle
        let (mut sum, mut peak, mut thumps, mut prev) = (0.0f32, 0.0f32, 0usize, 0.0f32);
        for _ in 0..360 {
            let y = r.step(&t, &c, DT);
            sum += y;
            peak = peak.max(y.abs());
            if prev <= 0.0 && y > 0.0 {
                thumps += 1;
            }
            prev = y;
        }
        assert!((19..=21).contains(&thumps), "{thumps} thumps at 20 rev/s");
        assert!(peak > 0.1, "{peak}");
        assert!((sum / 360.0).abs() < 0.01 * peak, "no pull: mean {}", sum / 360.0);
        // The rate follows the wheel.
        t.front_wheel_speeds = [22.62, 22.62];
        let mut r = RoadEvents::default();
        play(&mut r, &t, &c, 720);
        let (_, _, slow) = play(&mut r, &t, &c, 360);
        assert!((9..=11).contains(&slow), "{slow} at 10 rev/s");
        // Undamaged, or stopped: nothing.
        t.disc.tyre_damage = [3, 0];
        let (lo, hi, _) = play(&mut RoadEvents::default(), &t, &c, 720);
        assert!(hi.max(-lo) < 1e-3, "{lo}..{hi}");
    }

    #[test]
    fn a_brake_marker_ticks_once_on_the_way_past_and_never_on_a_jump() {
        let c = FfbSettings { brake_tick_on: true, ..FfbSettings::default() };
        let marks = sanitize_marks(vec![0.5, 0.001]);
        let len = 5000.0;
        // Drive from `from` to `to` at 300 km/h; the peak tick.
        let drive = |m: &mut BrakeMarker, from: f32, to: f32, in_pit: bool| {
            let step = 300.0 / 3.6 * DT;
            let mut d = from;
            let mut peak = 0.0f32;
            for _ in 0..((to - from) / step) as usize {
                peak = peak.max(m.step(&c, d.rem_euclid(len), len, in_pit, &marks, DT).abs());
                d += step;
            }
            peak
        };
        let mut m = BrakeMarker::default();
        assert!(drive(&mut m, 2400.0, 2600.0, false) > 0.05, "passing the mark");
        assert_eq!(drive(&mut m, 2600.0, 2700.0, false), 0.0, "once");
        // Across the line onto a mark just past it.
        let mut m = BrakeMarker::default();
        assert!(drive(&mut m, 4950.0, 5050.0, false) > 0.05, "across the line");
        // A flashback back past the mark re-arms it; a jump forward over it fires nothing.
        let mut m = BrakeMarker::default();
        drive(&mut m, 2400.0, 2600.0, false);
        drive(&mut m, 2550.0, 2560.0, false); // that tick has died away
        m.step(&c, 2300.0, len, false, &marks, DT);
        assert!(drive(&mut m, 2300.0, 2600.0, false) > 0.05, "after a flashback");
        let mut m = BrakeMarker::default();
        m.step(&c, 2400.0, len, false, &marks, DT);
        let jumped = m.step(&c, 2600.0, len, false, &marks, DT);
        assert_eq!(jumped, 0.0);
        // In the pits, on the first tick, or with the effect off: nothing.
        assert_eq!(drive(&mut BrakeMarker::default(), 2400.0, 2600.0, true), 0.0);
        let mut m = BrakeMarker::default();
        assert_eq!(m.step(&c, 2500.0, len, false, &marks, DT), 0.0);
        let off = FfbSettings::default();
        let mut m = BrakeMarker::default();
        for k in 0..1000 {
            assert_eq!(m.step(&off, 2400.0 + k as f32 * 0.25, len, false, &marks, DT), 0.0);
        }
    }

    #[test]
    fn marks_are_made_safe_to_walk() {
        let v = sanitize_marks(vec![0.7, f32::NAN, 0.2, 1.0, -0.1, 0.2, f32::INFINITY, 0.0]);
        assert_eq!(v, vec![0.0, 0.2, 0.7]);
        assert_eq!(sanitize_marks((0..200).map(|k| k as f32 / 200.0).collect()).len(), 64);
    }
}
