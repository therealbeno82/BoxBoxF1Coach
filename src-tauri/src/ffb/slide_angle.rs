//! Learns the front tyres' full-slide angle from the game's own tyre data — the
//! aligning model's Auto collapse angle.
//!
//! A fixed Trail Collapse Angle assumes the tyre lets go at the same slip angle
//! whatever the conditions. It doesn't: in the brush model the full-slide angle
//! is about `3·μ·Fz / C_α`, and both the grip μ and the cornering stiffness C_α
//! move with the track, the tyre and the load. Which way is not obvious — measured
//! in the game, the WET moves it OUT: grip fell ~17% but the tyre softened far
//! more (C_α about halved), so ~7° in the dry became ~11° in the wet. Guessing a
//! direction is exactly what this avoids. The game sends both halves of the tyre curve per front wheel
//! — slip angle, lateral force and vertical load — so rather than guess μ, this
//! fits the brush curve to what the game's tyre model is actually doing:
//!
//! `Fy / Fz = μ · (1 − (1 − ψ)³)`, `ψ = min(tan|α| / tan α_sl, 1)`
//!
//! Two unknowns, μ and α_sl. For a fixed α_sl the curve is linear in μ, so the
//! best μ — and how badly that candidate fits — falls out of running sums in
//! closed form. The learner keeps those sums for 40 candidate angles and picks
//! the one that fits best. A grid rather than a nonlinear solver because it
//! cannot diverge, it handles sliding samples naturally (the curve is flat past
//! ψ = 1), and its cost is fixed: 80 tiny updates per game frame.
//!
//! **What it trusts.** Only near-pure cornering on tarmac, at speed, on a loaded
//! tyre: braking or a locking wheel takes grip away from cornering and would read
//! as a tyre that saturates early. And it only believes a fit once the tyres have
//! actually been worked into the curved part — gentle driving cannot say where
//! the limit is, so it says nothing, and the angle in use stays at the manual
//! setting. See `confidence`.
//!
//! **Per tyre.** The slide angle also moves with LOAD — brush theory says it
//! should (`Fz / C_α`, with `C_α` growing slower than the load), and the game's
//! tyre logs agree: ~5° at 1500 N up to ~8.5° at 6000 N in the dry, ~8.3° to
//! ~12.5° in the wet. One angle for both fronts is therefore a compromise that
//! is wrong for both of them — too late for the light inside tyre, too early
//! for the loaded outside one that carries most of the steering force — and,
//! fitted over a mix of corners, it swings with whichever corners came last.
//! So alongside the single fit the learner keeps one per LOAD BAND
//! (`BAND_LOADS_N`), each sample shared between the two bands either side of
//! its own load, and `collapse_deg_at` hands each tyre the angle for the load
//! it carries now. Replayed over both logs, that describes the game's tyre
//! about a third better than the single angle does, with the grip banded in
//! both. Two things there are load-bearing: a band forgets only as it is fed
//! (forgetting on every frame emptied the bands a lap's other corners never
//! load, and threw most of the gain away), and a band that isn't sure yet
//! hands back the single fit rather than a guess.

use super::effects::smoothstep;
use super::settings::clampf;
use crate::telemetry::state::{FfbTelemetry, TYRE_INTER, TYRE_WET};

/// Candidate full-slide angles, log-spaced and deliberately wider than the
/// range the result is used in, so a fit at a range limit is still a real
/// minimum rather than one pinned to the grid's edge.
const GRID: usize = 40;
const GRID_LO_DEG: f64 = 2.5;
const GRID_HI_DEG: f64 = 30.0;
/// The range an Auto angle is used in — the manual slider's own.
pub const AUTO_MIN_DEG: f32 = 4.0;
pub const AUTO_MAX_DEG: f32 = 20.0;

/// Per Tyre's load bands: the vertical load (N) each band's fit is centred on.
/// A sample between two centres is shared between them in proportion to how
/// close it sits to each; one outside the range belongs to the end band. Set
/// from the two logs' loads (p10 ~1400 N, p90 ~5900 N); four did better than
/// three or five there.
pub const BANDS: usize = 4;
pub const BAND_LOADS_N: [f32; BANDS] = [1500.0, 3000.0, 4500.0, 6000.0];

/// Memory, in seconds of ACCEPTED cornering: about a lap's worth on most
/// circuits, so a drying line or a change of tyres is followed within a lap or
/// two. Time on a straight doesn't count, so a long one forgets nothing. A load
/// band counts only its OWN share of the samples, so it holds the same amount
/// of evidence over however long it takes to collect it.
const MEMORY_S: f64 = 15.0;
/// How quickly the angle in use follows a new fit. Slow enough that the weight
/// never visibly moves within a corner; quick against a stint.
const OUTPUT_TAU_S: f32 = 3.0;

// Sample gates.
const MIN_SPEED_KMH: f32 = 50.0;
const MIN_LOAD_N: f32 = 800.0;
const MIN_ALPHA_DEG: f32 = 0.1;
const MAX_ALPHA_DEG: f32 = 20.0;
const MAX_SLIP_RATIO: f32 = 0.05;
/// Longitudinal force allowed alongside the lateral before a sample counts as
/// combined slip (braking): `|Fx| ≤ LON_SHARE·|Fy| + LON_FLOOR_N`.
const LON_SHARE: f32 = 0.25;
const LON_FLOOR_N: f32 = 200.0;
/// No racing tyre's normalised lateral force gets near this; a value above it
/// is a load glitch (a wheel landing off a kerb), not grip.
const MAX_MU: f32 = 4.0;

/// Where the brush curve reaches 95% of its grip, as a share of the full-slide
/// angle: `1 − (1 − ψ)³ = 0.95` at `ψ = 1 − 0.05^(1/3)`. The full-slide angle is
/// where the curve STOPS rising, which on the game's tyre (a long flat plateau)
/// is well past where the grip is effectively all used — so this, not the
/// full-slide angle, is the tyre's limit as a driver feels it. Checked on the
/// real logs: dry, loaded 0.6316 × 8.5° = 5.4° against a measured 95% at ~5°;
/// wet 0.6316 × ~12° = 7.6° against ~7.5-8°. The Limit Cue and the front-limit
/// coaching channel both measure slip against it.
pub const PEAK_FRAC: f32 = 0.6316;

/// The brush model's normalised force at `psi` (0 at no slip, 1 at full slide).
fn brush(psi: f64) -> f64 {
    if psi >= 1.0 {
        1.0
    } else {
        let one = 1.0 - psi;
        1.0 - one * one * one
    }
}

/// How a tyre at `fz` newtons is shared between the load bands: two adjacent
/// bands, in proportion, summing to 1 — so anything read through it is
/// continuous in load.
fn band_weights(fz: f32) -> [f32; BANDS] {
    let mut m = [0.0; BANDS];
    if fz <= BAND_LOADS_N[0] {
        m[0] = 1.0;
    } else if fz >= BAND_LOADS_N[BANDS - 1] {
        m[BANDS - 1] = 1.0;
    } else {
        for b in 0..BANDS - 1 {
            if fz < BAND_LOADS_N[b + 1] {
                let f = (fz - BAND_LOADS_N[b]) / (BAND_LOADS_N[b + 1] - BAND_LOADS_N[b]);
                m[b] = 1.0 - f;
                m[b + 1] = f;
                break;
            }
        }
    }
    m
}

/// Exponentially-forgotten sums over accepted samples, weighted by time — all
/// one brush fit needs.
#[derive(Clone)]
struct Sums {
    s_yg: [f64; GRID],
    s_gg: [f64; GRID],
    s_yy: f64,
    s_w: f64,
    /// Σ w·tan⁴α — a soft upper quantile of how hard the tyres were worked.
    s_t4: f64,
}

impl Sums {
    const fn new() -> Self {
        Self { s_yg: [0.0; GRID], s_gg: [0.0; GRID], s_yy: 0.0, s_w: 0.0, s_t4: 0.0 }
    }

    fn forget(&mut self, d: f64) {
        self.s_yy *= d;
        self.s_w *= d;
        self.s_t4 *= d;
        for j in 0..GRID {
            self.s_yg[j] *= d;
            self.s_gg[j] *= d;
        }
    }

    fn add(&mut self, inv_t: &[f64; GRID], ws: f64, tan_a: f64, y: f64) {
        self.s_yy += ws * y * y;
        self.s_w += ws;
        self.s_t4 += ws * tan_a.powi(4);
        for j in 0..GRID {
            let g = brush(tan_a * inv_t[j]);
            self.s_yg[j] += ws * y * g;
            self.s_gg[j] += ws * g * g;
        }
    }

    /// The best-fitting full-slide angle (deg), the grip it implies, and how far
    /// to believe it (0..1) — or None while there is nothing to fit.
    fn fit(&self) -> Option<(f32, f32, f32)> {
        if self.s_w <= 1e-6 {
            return None;
        }
        let mut res = [f64::INFINITY; GRID];
        for j in 0..GRID {
            if self.s_gg[j] > 1e-12 {
                res[j] = self.s_yy - self.s_yg[j] * self.s_yg[j] / self.s_gg[j];
            }
        }
        let (jb, _) = res
            .iter()
            .enumerate()
            .filter(|(_, r)| r.is_finite())
            .min_by(|a, b| a.1.total_cmp(b.1))?;
        let ratio = (GRID_HI_DEG / GRID_LO_DEG).powf(1.0 / (GRID - 1) as f64);
        // A minimum on the grid's edge is no minimum at all: the data is either
        // still straight-line at the widest candidate (it can't say where the
        // limit is) or bent before the narrowest (it isn't a tyre curve).
        let edge = jb == 0 || jb == GRID - 1;
        // Parabolic refinement between neighbours, in log-angle.
        let mut x = jb as f64;
        if !edge {
            let (a, b, c) = (res[jb - 1], res[jb], res[jb + 1]);
            let den = a - 2.0 * b + c;
            if den > 1e-15 {
                x += (0.5 * (a - c) / den).clamp(-0.5, 0.5);
            }
        }
        let deg = GRID_LO_DEG * ratio.powf(x);
        let mu = self.s_yg[jb] / self.s_gg[jb].max(1e-12);
        // How far the tyres were worked, as a share of this fit's own slide
        // angle. Below ~a sixth the curve is barely bent and every wide
        // candidate fits as well as the next; from ~a third, the bend is
        // unmistakable.
        let t_work = (self.s_t4 / self.s_w).powf(0.25);
        let reach = t_work * (1.0 / deg.to_radians().tan());
        let conf = if edge {
            0.0
        } else {
            // And enough of it: a few seconds of cornering, not one corner's apex.
            smoothstep(0.15, 0.35, reach as f32) * smoothstep(2.0, 6.0, self.s_w as f32)
        };
        Some((deg as f32, mu as f32, conf))
    }
}

/// What a fit is believed to say, smoothed for use: what the gauges, the trace
/// and the engine read.
#[derive(Clone, Copy, Default)]
struct Belief {
    learned: Option<f32>,
    conf: f32,
    grip: f32,
}

impl Belief {
    /// Follow `fit` for one frame; `a` is the frame's share of OUTPUT_TAU_S.
    fn follow(&mut self, a: f32, fit: Option<(f32, f32, f32)>) {
        let (deg, mu, conf) = fit.unwrap_or((0.0, 0.0, 0.0));
        self.conf += a * (conf - self.conf);
        if conf > 0.05 {
            let deg = clampf(deg, AUTO_MIN_DEG, AUTO_MAX_DEG);
            // Moves only as fast as the fit is believed, so a doubtful fit can't
            // drag a good one around.
            match self.learned {
                None => {
                    self.learned = Some(deg);
                    self.grip = mu;
                }
                Some(l) => {
                    self.learned = Some(l + a * conf * (deg - l));
                    self.grip += a * conf * (mu - self.grip);
                }
            }
        }
    }

    /// `fallback` moved towards the learned angle as far as it is believed.
    fn blend(&self, fallback: f32) -> f32 {
        match self.learned {
            Some(l) => fallback + clampf(self.conf, 0.0, 1.0) * (l - fallback),
            None => fallback,
        }
    }
}

#[derive(Clone)]
pub struct SlideAngleLearner {
    /// 1 / tan(candidate angle).
    inv_t: [f64; GRID],
    /// The single fit, over both fronts at every load: Auto's angle, and the
    /// fallback for a load band that isn't sure.
    all: Sums,
    belief: Belief,
    /// One fit per load band: Per Tyre's angles.
    bands: [Sums; BANDS],
    band_belief: [Belief; BANDS],
}

impl Default for SlideAngleLearner {
    fn default() -> Self {
        Self::new()
    }
}

impl SlideAngleLearner {
    pub fn new() -> Self {
        let mut inv_t = [0.0; GRID];
        let ratio = (GRID_HI_DEG / GRID_LO_DEG).powf(1.0 / (GRID - 1) as f64);
        for (j, v) in inv_t.iter_mut().enumerate() {
            *v = 1.0 / (GRID_LO_DEG * ratio.powi(j as i32)).to_radians().tan();
        }
        Self {
            inv_t,
            all: Sums::new(),
            belief: Belief::default(),
            bands: [const { Sums::new() }; BANDS],
            band_belief: [Belief::default(); BANDS],
        }
    }

    /// Forget everything learned.
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// One game frame, `w` seconds long. Returns which front tyres it learned
    /// from (bit 0 FL, bit 1 FR) — the trace records that, so an offline look at
    /// the curve can use exactly the samples the fit did.
    pub fn observe(&mut self, t: &FfbTelemetry, w: f32) -> u8 {
        let w = if w.is_finite() { clampf(w, 0.0, 0.1) as f64 } else { 0.0 };
        if w <= 0.0 {
            return 0;
        }
        let samples = [sample(t, 0), sample(t, 1)];
        let used = samples.iter().enumerate().fold(0u8, |m, (i, s)| if s.is_some() { m | (1 << i) } else { m });
        if used != 0 {
            // Forget once per frame, by the frame's length; each tyre then adds
            // half a frame, so two tyres cornering for MEMORY_S fill the memory.
            self.all.forget((-w / MEMORY_S).exp());
            let ws = 0.5 * w;
            let mut fed = [0.0f64; BANDS];
            for &(tan_a, y, fz) in samples.iter().flatten() {
                self.all.add(&self.inv_t, ws, tan_a, y);
                for (f, m) in fed.iter_mut().zip(band_weights(fz)) {
                    *f += ws * m as f64;
                }
            }
            // A band forgets by what it was FED this frame, not by the frame:
            // the same memory as the single fit, counted in its own samples.
            for (b, &f) in fed.iter().enumerate() {
                if f > 0.0 {
                    self.bands[b].forget((-f / MEMORY_S).exp());
                }
            }
            for &(tan_a, y, fz) in samples.iter().flatten() {
                for (b, m) in band_weights(fz).into_iter().enumerate() {
                    if m > 0.0 {
                        self.bands[b].add(&self.inv_t, ws * m as f64, tan_a, y);
                    }
                }
            }
        }
        let a = 1.0 - (-(w as f32) / OUTPUT_TAU_S).exp();
        self.belief.follow(a, self.all.fit());
        for b in 0..BANDS {
            self.band_belief[b].follow(a, self.bands[b].fit());
        }
        used
    }

    /// Auto's collapse angle (deg): the single learned one as far as it is
    /// believed, the manual setting otherwise.
    pub fn collapse_deg(&self, manual_deg: f32) -> f32 {
        self.belief.blend(clampf(manual_deg, AUTO_MIN_DEG, AUTO_MAX_DEG))
    }

    /// Per Tyre's collapse angle (deg) for a front tyre carrying `fz` newtons:
    /// each load band's angle as far as it is believed, Auto's (above) where it
    /// isn't, blended between the bands either side of the load — so it moves
    /// smoothly as weight transfers, and never steps.
    pub fn collapse_deg_at(&self, manual_deg: f32, fz: f32) -> f32 {
        let auto = self.collapse_deg(manual_deg);
        if !fz.is_finite() {
            return auto;
        }
        let mut deg = 0.0;
        for (m, belief) in band_weights(fz).into_iter().zip(&self.band_belief) {
            if m > 0.0 {
                deg += m * belief.blend(auto);
            }
        }
        clampf(deg, AUTO_MIN_DEG, AUTO_MAX_DEG)
    }

    pub fn learned_deg(&self) -> Option<f32> {
        self.belief.learned
    }
    pub fn confidence(&self) -> f32 {
        self.belief.conf
    }
    /// The peak normalised lateral force (≈ μ) the fit implies.
    pub fn grip(&self) -> f32 {
        self.belief.grip
    }
    /// Each load band's learned angle (deg, None until it has one) and how far
    /// it is believed, lightest band first.
    pub fn band_learned_deg(&self) -> [Option<f32>; BANDS] {
        self.band_belief.map(|b| b.learned)
    }
    pub fn band_confidence(&self) -> [f32; BANDS] {
        self.band_belief.map(|b| b.conf)
    }
}

// ── One memory per kind of tyre ──

/// Until a wet-weather tyre has been learned, Auto starts it from the Trail
/// Collapse Angle times this. Measured on three circuits, inters let go
/// ~1.5-1.6× further out than slicks (median ~10.5° against ~6.7°), so a fresh
/// inter memory starting from the slick setting would lighten the wheel far too
/// early for the half minute it takes to learn.
pub const WET_FALLBACK_RATIO: f32 = 1.5;

/// The grip (≈ μ) each kind of tyre is taken to have until it has been learned,
/// and DRY_GRIP is also grip compensation's reference: the grip that gets no
/// compensation. Measured: slicks 1.64-1.70 on three circuits (softs and
/// mediums), inters 1.32-1.40. Full wets have not been measured yet and borrow
/// the inters' figure.
pub const DRY_GRIP: f32 = 1.68;
pub const INTER_GRIP: f32 = 1.34;

/// The tyre learner as the engine uses it: a separate `SlideAngleLearner` for
/// slicks, inters and full wets, fed and read according to the tyre fitted.
///
/// One memory for everything was measured to go wrong: a dry race started with
/// the learner still holding the previous session's inters, and for ~10-30 s the
/// fit over a MIX of wet and dry samples landed outside both (grip 1.23 and
/// 4.7°, where the dry tyre is ~1.69 and ~7°) before settling 40-70 s later. A
/// brush fit to two different curves is not a blend of their answers. With a
/// memory per tyre, a pit stop switches to the right one at once, and a gradual
/// change on the same tyre (rain arriving on slicks, a line drying on inters) is
/// a slowly moving curve that the 15 s memory follows cleanly.
#[derive(Clone, Default)]
pub struct TyreMemory {
    by_type: [SlideAngleLearner; 3],
    /// `TYRE_*` of the tyre on the newest frame learned from.
    tyre: u8,
}

impl TyreMemory {
    pub fn new() -> Self {
        Self::default()
    }

    /// Slick 0, inter 1, wet 2; a frame that doesn't say (0, or demo data
    /// without a compound) is read as a slick.
    fn slot(tyre: u8) -> usize {
        match tyre {
            TYRE_INTER => 1,
            TYRE_WET => 2,
            _ => 0,
        }
    }

    fn active(&self) -> &SlideAngleLearner {
        &self.by_type[Self::slot(self.tyre)]
    }

    /// Forget every tyre.
    pub fn reset(&mut self) {
        for l in self.by_type.iter_mut() {
            l.reset();
        }
        self.tyre = 0;
    }

    /// One game frame, into the memory of the tyre fitted on it.
    pub fn observe(&mut self, t: &FfbTelemetry, w: f32) -> u8 {
        self.tyre = t.disc.tyre;
        self.by_type[Self::slot(self.tyre)].observe(t, w)
    }

    /// The angle used where nothing is learned yet: the setting on slicks, the
    /// setting × WET_FALLBACK_RATIO on a wet-weather tyre.
    fn fallback(&self, manual_deg: f32) -> f32 {
        if Self::slot(self.tyre) == 0 {
            manual_deg
        } else {
            clampf(manual_deg * WET_FALLBACK_RATIO, AUTO_MIN_DEG, AUTO_MAX_DEG)
        }
    }

    pub fn collapse_deg(&self, manual_deg: f32) -> f32 {
        self.active().collapse_deg(self.fallback(manual_deg))
    }

    pub fn collapse_deg_at(&self, manual_deg: f32, fz: f32) -> f32 {
        self.active().collapse_deg_at(self.fallback(manual_deg), fz)
    }

    /// The grip grip compensation should use: the learned grip of the tyre
    /// fitted, as far as it is believed, that tyre's assumed grip otherwise —
    /// so a pit stop onto inters compensates at once, and learning refines it.
    pub fn comp_grip(&self) -> f32 {
        let assumed = if Self::slot(self.tyre) == 0 { DRY_GRIP } else { INTER_GRIP };
        let l = self.active();
        match l.learned_deg() {
            Some(_) if l.grip() > 0.5 => assumed + clampf(l.confidence(), 0.0, 1.0) * (l.grip() - assumed),
            _ => assumed,
        }
    }

    pub fn tyre(&self) -> u8 {
        self.tyre
    }
    pub fn learned_deg(&self) -> Option<f32> {
        self.active().learned_deg()
    }
    pub fn confidence(&self) -> f32 {
        self.active().confidence()
    }
    pub fn grip(&self) -> f32 {
        self.active().grip()
    }
    pub fn band_learned_deg(&self) -> [Option<f32>; BANDS] {
        self.active().band_learned_deg()
    }
    pub fn band_confidence(&self) -> [f32; BANDS] {
        self.active().band_confidence()
    }
}

/// One front tyre's (tan α, Fy/Fz, Fz), if it is a sample worth learning from.
fn sample(t: &FfbTelemetry, i: usize) -> Option<(f64, f64, f32)> {
    let a = t.front_slip_angles[i].abs();
    let fy = t.front_lat_forces[i].abs();
    let fx = t.front_lon_forces[i].abs();
    let fz = t.front_vert_forces[i];
    let sr = t.slip_ratios[2 + i].abs();
    if !(a.is_finite() && fy.is_finite() && fx.is_finite() && fz.is_finite() && sr.is_finite()) {
        return None;
    }
    // Tarmac only: a kerb, grass or a puddle is a different curve, and mixing
    // it in would teach the fit about the wrong surface.
    if t.speed_kmh < MIN_SPEED_KMH || fz < MIN_LOAD_N || t.disc.surface[2 + i] != 0 {
        return None;
    }
    if a < MIN_ALPHA_DEG.to_radians() || a > MAX_ALPHA_DEG.to_radians() {
        return None;
    }
    if sr > MAX_SLIP_RATIO || fx > LON_SHARE * fy + LON_FLOOR_N {
        return None;
    }
    let y = fy / fz;
    if y > MAX_MU {
        return None;
    }
    Some((a.tan() as f64, y as f64, fz))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A front tyre sample: slip angle (deg), lateral force, vertical load.
    fn frame(fl: (f32, f32, f32), fr: (f32, f32, f32)) -> FfbTelemetry {
        FfbTelemetry {
            speed_kmh: 160.0,
            front_slip_angles: [fl.0.to_radians(), fr.0.to_radians()],
            front_lat_forces: [fl.1, -fr.1],
            front_vert_forces: [fl.2, fr.2],
            ..FfbTelemetry::default()
        }
    }

    /// A tyre curve: normalised lateral force at a slip angle (deg).
    type Curve = dyn Fn(f32) -> f32;

    fn brush_curve(slide_deg: f32, mu: f32) -> impl Fn(f32) -> f32 {
        move |a: f32| {
            let psi = (a.to_radians().tan() / slide_deg.to_radians().tan()) as f64;
            mu * brush(psi) as f32
        }
    }

    /// Lap-like driving: corners whose peak slip angle cycles through `peaks`
    /// (deg), ramping in over 1.5 s, held 1 s, out over 1.5 s, then a 2 s
    /// straight. The outside front carries more load; the inside one runs a
    /// little more slip angle. `noise` adds a deterministic scatter.
    fn drive(l: &mut SlideAngleLearner, curve: &Curve, peaks: &[f32], secs: f32, hz: f32, noise: f32) {
        drive_loaded(l, &|a, _fz| curve(a), peaks, secs, hz, noise);
    }

    /// `drive`, for a curve that depends on the tyre's load: (slip angle deg, Fz N).
    fn drive_loaded(l: &mut SlideAngleLearner, curve: &dyn Fn(f32, f32) -> f32, peaks: &[f32], secs: f32, hz: f32, noise: f32) {
        let dt = 1.0 / hz;
        let mut seed: u32 = 12345;
        let mut rnd = move || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0
        };
        let n = (secs * hz) as usize;
        for k in 0..n {
            let t = k as f32 * dt;
            let cycle = (t / 6.0) as usize;
            let ph = t - cycle as f32 * 6.0;
            let peak = peaks[cycle % peaks.len()];
            let shape = if ph < 1.5 {
                ph / 1.5
            } else if ph < 2.5 {
                1.0
            } else if ph < 4.0 {
                (4.0 - ph) / 1.5
            } else {
                0.0
            };
            let (fz_o, fz_i) = (5200.0 + 400.0 * shape, 2600.0 - 400.0 * shape);
            let (a_o, a_i) = (peak * shape, peak * shape * 1.15);
            let fy_o = curve(a_o, fz_o) * fz_o * (1.0 + noise * rnd());
            let fy_i = curve(a_i, fz_i) * fz_i * (1.0 + noise * rnd());
            let jit = noise * 2.0;
            l.observe(&frame((a_o + jit * rnd(), fy_o, fz_o), (a_i + jit * rnd(), fy_i, fz_i)), dt);
        }
    }

    /// Both fronts at one fixed load, the same corner cycle as `drive`.
    fn drive_at(l: &mut SlideAngleLearner, curve: &Curve, peaks: &[f32], secs: f32, fz: f32) {
        let dt = 1.0 / 60.0;
        for k in 0..(secs * 60.0) as usize {
            let t = k as f32 * dt;
            let cycle = (t / 6.0) as usize;
            let ph = t - cycle as f32 * 6.0;
            let shape = if ph < 1.5 { ph / 1.5 } else if ph < 2.5 { 1.0 } else if ph < 4.0 { (4.0 - ph) / 1.5 } else { 0.0 };
            let a = peaks[cycle % peaks.len()] * shape;
            l.observe(&frame((a, curve(a) * fz, fz), (a, curve(a) * fz, fz)), dt);
        }
    }

    /// A tyre whose slide angle grows with load, as the game's does: 4.5° at
    /// 1500 N, one degree per 1000 N above it.
    fn load_slide_deg(fz: f32) -> f32 {
        4.5 + (fz - 1500.0) / 1000.0
    }
    fn load_curve(a: f32, fz: f32) -> f32 {
        let psi = (a.to_radians().tan() / load_slide_deg(fz).to_radians().tan()) as f64;
        1.7 * brush(psi) as f32
    }

    /// `drive`'s corner cycle into a `TyreMemory`, with `tyre` fitted.
    fn drive_on(m: &mut TyreMemory, tyre: u8, curve: &Curve, peaks: &[f32], secs: f32) {
        let dt = 1.0 / 60.0;
        for k in 0..(secs * 60.0) as usize {
            let t = k as f32 * dt;
            let cycle = (t / 6.0) as usize;
            let ph = t - cycle as f32 * 6.0;
            let shape = if ph < 1.5 { ph / 1.5 } else if ph < 2.5 { 1.0 } else if ph < 4.0 { (4.0 - ph) / 1.5 } else { 0.0 };
            let peak = peaks[cycle % peaks.len()];
            let (fz_o, fz_i) = (5200.0 + 400.0 * shape, 2600.0 - 400.0 * shape);
            let (a_o, a_i) = (peak * shape, peak * shape * 1.15);
            let mut f = frame((a_o, curve(a_o) * fz_o, fz_o), (a_i, curve(a_i) * fz_i, fz_i));
            f.disc.tyre = tyre;
            m.observe(&f, dt);
        }
    }

    #[test]
    fn the_peak_fraction_is_where_the_brush_curve_has_95_percent_of_its_grip() {
        assert!((brush(PEAK_FRAC as f64) - 0.95).abs() < 1e-4, "{}", brush(PEAK_FRAC as f64));
    }

    #[test]
    fn a_pit_stop_switches_to_that_tyre_s_own_memory_at_once() {
        use crate::telemetry::state::TYRE_SLICK;
        let mut m = TyreMemory::new();
        drive_on(&mut m, TYRE_SLICK, &brush_curve(7.0, 1.68), &[3.5, 5.6, 7.7], 120.0);
        let slick = m.collapse_deg(8.0);
        assert!((slick - 7.0).abs() < 0.4, "slicks {slick}°");
        // Onto inters: their own curve, learned from scratch, never mixed with
        // the slicks' samples.
        drive_on(&mut m, TYRE_INTER, &brush_curve(10.8, 1.34), &[5.4, 8.6, 11.9], 120.0);
        let inter = m.collapse_deg(8.0);
        assert!((inter - 10.8).abs() < 0.5, "inters {inter}°");
        assert!((m.comp_grip() - 1.34).abs() < 0.06, "inter grip {}", m.comp_grip());
        // Back onto slicks: the first frame on them already has the slick answer.
        drive_on(&mut m, TYRE_SLICK, &brush_curve(7.0, 1.68), &[0.0], 1.0 / 60.0);
        assert!((m.collapse_deg(8.0) - slick).abs() < 0.05, "{} vs {slick}", m.collapse_deg(8.0));
        assert!((m.comp_grip() - 1.68).abs() < 0.06, "slick grip {}", m.comp_grip());
        // Relearn forgets every tyre.
        m.reset();
        assert_eq!(m.collapse_deg(8.0), 8.0);
        assert_eq!(m.learned_deg(), None);
    }

    #[test]
    fn a_tyre_not_yet_learned_starts_from_its_own_assumptions() {
        use crate::telemetry::state::{TYRE_SLICK, TYRE_UNKNOWN};
        let mut m = TyreMemory::new();
        // A straight-line frame: nothing to learn, but it says what is fitted.
        drive_on(&mut m, TYRE_INTER, &brush_curve(10.0, 1.3), &[0.0], 1.0);
        assert!((m.collapse_deg(8.0) - 8.0 * WET_FALLBACK_RATIO).abs() < 1e-4);
        assert!((m.collapse_deg_at(8.0, 5000.0) - 8.0 * WET_FALLBACK_RATIO).abs() < 1e-4);
        assert_eq!(m.comp_grip(), INTER_GRIP);
        // Bounded like every other angle: a 16° setting can't make a 24° fallback.
        assert_eq!(m.collapse_deg(16.0), AUTO_MAX_DEG);
        drive_on(&mut m, TYRE_SLICK, &brush_curve(7.0, 1.68), &[0.0], 1.0);
        assert_eq!((m.collapse_deg(8.0), m.comp_grip()), (8.0, DRY_GRIP));
        // A frame that doesn't say which tyre is read as a slick.
        drive_on(&mut m, TYRE_UNKNOWN, &brush_curve(7.0, 1.68), &[0.0], 1.0);
        assert_eq!((m.collapse_deg(8.0), m.comp_grip()), (8.0, DRY_GRIP));
    }

    #[test]
    fn each_tyre_gets_the_slide_angle_for_its_own_load() {
        let mut l = SlideAngleLearner::new();
        // `drive` puts the outside front at 5200-5600 N, the inside one at
        // 2200-2600 N, and works both past their slide angles.
        drive_loaded(&mut l, &load_curve, &[4.0, 6.5, 9.0], 180.0, 60.0, 0.0);
        let (inside, outside) = (l.collapse_deg_at(10.0, 2400.0), l.collapse_deg_at(10.0, 5400.0));
        assert!((inside - load_slide_deg(2400.0)).abs() < 0.6, "inside {inside}° for {}°", load_slide_deg(2400.0));
        assert!((outside - load_slide_deg(5400.0)).abs() < 0.6, "outside {outside}° for {}°", load_slide_deg(5400.0));
        // The single fit is the compromise between them.
        let single = l.collapse_deg(10.0);
        assert!(single > inside + 0.5 && single < outside - 0.5, "{inside} < {single} < {outside}");
        // And Relearn forgets the bands too.
        l.reset();
        assert_eq!(l.collapse_deg_at(10.0, 5400.0), 10.0);
    }

    #[test]
    fn a_load_nothing_was_learned_at_falls_back_to_the_single_angle() {
        let mut l = SlideAngleLearner::new();
        drive_at(&mut l, &brush_curve(8.0, 1.6), &[4.0, 6.4, 8.8], 120.0, 5400.0);
        let single = l.collapse_deg(10.0);
        assert!((single - 8.0).abs() < 0.4, "single {single}°");
        // The light bands never saw a sample: they hand back Auto's angle, not
        // the manual one and not a guess.
        assert_eq!(l.band_learned_deg()[0], None);
        assert!((l.collapse_deg_at(10.0, 1500.0) - single).abs() < 1e-6);
        assert!((l.collapse_deg_at(10.0, 5400.0) - 8.0).abs() < 0.4);
        // A load reading that isn't a number is no reason to move off Auto either.
        assert_eq!(l.collapse_deg_at(10.0, f32::NAN), single);
    }

    #[test]
    fn the_per_tyre_angle_is_continuous_and_bounded_in_load() {
        let mut l = SlideAngleLearner::new();
        drive_loaded(&mut l, &load_curve, &[4.0, 6.5, 9.0], 180.0, 60.0, 0.0);
        let mut prev = l.collapse_deg_at(10.0, -100.0);
        let mut fz = -100.0;
        while fz < 12_000.0 {
            fz += 5.0;
            let d = l.collapse_deg_at(10.0, fz);
            assert!(d.is_finite() && (AUTO_MIN_DEG..=AUTO_MAX_DEG).contains(&d), "{d}° at {fz} N");
            // Weight transfer moves it smoothly: no step anywhere, band edges included.
            assert!((d - prev).abs() < 0.02, "{prev}° → {d}° at {fz} N");
            prev = d;
        }
    }

    #[test]
    fn it_finds_a_brush_tyre_s_full_slide_angle_and_grip() {
        let mut l = SlideAngleLearner::new();
        drive(&mut l, &brush_curve(7.0, 1.6), &[3.5, 5.6, 7.7], 120.0, 60.0, 0.0);
        let got = l.learned_deg().unwrap();
        assert!((got - 7.0).abs() < 0.4, "learned {got}°");
        assert!(l.confidence() > 0.8, "conf {}", l.confidence());
        assert!((l.grip() - 1.6).abs() < 0.08, "grip {}", l.grip());
        // Believed, so it is what the trail uses — whatever the manual angle.
        assert!((l.collapse_deg(12.0) - got).abs() < 0.5);
    }

    #[test]
    fn it_follows_the_tyre_when_the_track_gets_wet() {
        let mut l = SlideAngleLearner::new();
        drive(&mut l, &brush_curve(7.0, 1.6), &[3.5, 5.6, 7.7], 120.0, 60.0, 0.0);
        // What the game's tyre measurably does (dry vs wet qualifying traces,
        // 2026-11-28): less grip, and a tyre so much softer that the slide
        // angle moves OUT, ~7° → ~11°.
        let wet = 10.8;
        drive(&mut l, &brush_curve(wet, 1.4), &[5.4, 8.6, 11.9], 120.0, 60.0, 0.0);
        let got = l.learned_deg().unwrap();
        assert!((got - wet).abs() < 0.5, "learned {got}° for {wet}°");
        assert!((l.grip() - 1.4).abs() < 0.08, "grip {}", l.grip());
    }

    #[test]
    fn it_follows_a_tyre_whose_grip_falls_with_the_same_stiffness() {
        // The other direction, which the brush model predicts for less grip on
        // an unchanged tyre — Auto must not assume either one.
        let mut l = SlideAngleLearner::new();
        drive(&mut l, &brush_curve(7.0, 1.6), &[3.5, 5.6, 7.7], 120.0, 60.0, 0.0);
        let less = 7.0 * 1.1 / 1.6;
        drive(&mut l, &brush_curve(less, 1.1), &[2.4, 3.9, 5.3], 120.0, 60.0, 0.0);
        let got = l.learned_deg().unwrap();
        assert!((got - less).abs() < 0.4, "learned {got}° for {less}°");
        assert!((l.grip() - 1.1).abs() < 0.08, "grip {}", l.grip());
    }

    #[test]
    fn gentle_driving_teaches_it_nothing_and_the_manual_angle_stands() {
        let mut l = SlideAngleLearner::new();
        // A tyre that slides at 8°, never asked for more than 1.2°.
        drive(&mut l, &brush_curve(8.0, 1.6), &[0.8, 1.2], 120.0, 60.0, 0.0);
        assert!(l.confidence() < 0.1, "conf {}", l.confidence());
        assert!((l.collapse_deg(10.0) - 10.0).abs() < 0.3, "{}", l.collapse_deg(10.0));
        for fz in [1500.0, 2400.0, 5400.0] {
            assert!((l.collapse_deg_at(10.0, fz) - 10.0).abs() < 0.3, "{} at {fz} N", l.collapse_deg_at(10.0, fz));
        }
    }

    #[test]
    fn braking_kerbs_slow_corners_and_light_wheels_are_never_learned_from() {
        let mut l = SlideAngleLearner::new();
        let ok = frame((5.0, 6000.0, 5000.0), (5.0, 6000.0, 5000.0));
        let rejected = [
            FfbTelemetry { front_lon_forces: [-4000.0, -4000.0], ..ok },
            FfbTelemetry { slip_ratios: [0.0, 0.0, -0.12, -0.12], ..ok },
            FfbTelemetry { speed_kmh: 30.0, ..ok },
            FfbTelemetry { front_vert_forces: [300.0, 300.0], ..ok },
            FfbTelemetry { disc: crate::telemetry::state::FfbDiscrete { surface: [0, 0, 1, 7], ..Default::default() }, ..ok },
            FfbTelemetry { front_slip_angles: [0.6, 0.6], ..ok }, // a spin, ~34°
            FfbTelemetry { front_lat_forces: [f32::NAN, f32::INFINITY], ..ok },
        ];
        for s in rejected.iter() {
            for _ in 0..600 {
                assert_eq!(l.observe(s, 1.0 / 60.0), 0);
            }
        }
        assert_eq!(l.learned_deg(), None);
        assert_eq!(l.collapse_deg(10.0), 10.0);
        assert_eq!(l.observe(&ok, 1.0 / 60.0), 0b11);
    }

    #[test]
    fn scatter_does_not_throw_it() {
        let mut l = SlideAngleLearner::new();
        drive(&mut l, &brush_curve(6.0, 1.7), &[3.0, 4.8, 6.6], 150.0, 60.0, 0.08);
        let got = l.learned_deg().unwrap();
        assert!((got - 6.0).abs() < 0.6, "learned {got}°");
    }

    #[test]
    fn the_game_s_frame_rate_does_not_change_what_it_learns() {
        let (mut a, mut b) = (SlideAngleLearner::new(), SlideAngleLearner::new());
        drive(&mut a, &brush_curve(7.0, 1.6), &[3.5, 5.6, 7.7], 90.0, 60.0, 0.0);
        drive(&mut b, &brush_curve(7.0, 1.6), &[3.5, 5.6, 7.7], 90.0, 30.0, 0.0);
        let (la, lb) = (a.learned_deg().unwrap(), b.learned_deg().unwrap());
        assert!((la - lb).abs() < 0.15, "{la} vs {lb}");
        assert!((a.confidence() - b.confidence()).abs() < 0.05);
        // The load bands too: they forget by what they are fed, which is time.
        let (mut a, mut b) = (SlideAngleLearner::new(), SlideAngleLearner::new());
        drive_loaded(&mut a, &load_curve, &[4.0, 6.5, 9.0], 120.0, 60.0, 0.0);
        drive_loaded(&mut b, &load_curve, &[4.0, 6.5, 9.0], 120.0, 30.0, 0.0);
        for fz in [2400.0, 5400.0] {
            let (pa, pb) = (a.collapse_deg_at(10.0, fz), b.collapse_deg_at(10.0, fz));
            assert!((pa - pb).abs() < 0.15, "{pa} vs {pb} at {fz} N");
        }
    }

    #[test]
    fn whatever_it_is_fed_the_angle_it_hands_out_is_bounded() {
        let mut l = SlideAngleLearner::new();
        // A tyre that "saturates" almost at once, then one that never does.
        drive(&mut l, &brush_curve(0.5, 1.5), &[3.0, 6.0], 60.0, 60.0, 0.0);
        let a = l.collapse_deg(10.0);
        assert!(a.is_finite() && (AUTO_MIN_DEG..=AUTO_MAX_DEG).contains(&a), "{a}");
        drive(&mut l, &|x: f32| x * 0.3, &[3.0, 8.0], 120.0, 60.0, 0.0);
        let b = l.collapse_deg(10.0);
        assert!(b.is_finite() && (AUTO_MIN_DEG..=AUTO_MAX_DEG).contains(&b), "{b}");
        for fz in [0.0, 1500.0, 2400.0, 5400.0, 9000.0, f32::INFINITY] {
            let p = l.collapse_deg_at(10.0, fz);
            assert!(p.is_finite() && (AUTO_MIN_DEG..=AUTO_MAX_DEG).contains(&p), "{p} at {fz}");
        }
        // And a NaN or a zero-length frame changes nothing at all.
        let before = (l.learned_deg(), l.confidence());
        let ok = frame((5.0, 6000.0, 5000.0), (5.0, 6000.0, 5000.0));
        assert_eq!(l.observe(&ok, f32::NAN), 0);
        assert_eq!(l.observe(&ok, 0.0), 0);
        assert_eq!((l.learned_deg(), l.confidence()), before);
    }

    #[test]
    fn on_a_magic_formula_tyre_it_tracks_where_the_curve_peaks() {
        // The game's tyre is probably not a brush tyre; a Pacejka-style curve
        // with a rounded peak is the likelier shape. The fit can't match it
        // exactly — it lands at ~0.8x the peak angle, where a brush tyre with
        // the same stiffness and grip would already be fully sliding, because a
        // magic-formula curve creeps up to its peak rather than meeting it — but
        // it must follow the peak around in proportion, and read the grip right.
        let mf = |peak_deg: f32| {
            let c = 1.3_f32;
            let b = (std::f32::consts::FRAC_PI_2 / c).tan() / peak_deg.to_radians();
            move |a: f32| 1.6 * (c * (b * a.to_radians()).atan()).sin()
        };
        let mut got = Vec::new();
        for peak in [6.0_f32, 10.0] {
            let mut l = SlideAngleLearner::new();
            drive(&mut l, &mf(peak), &[peak * 0.5, peak * 0.8, peak * 1.1], 120.0, 60.0, 0.0);
            let d = l.learned_deg().unwrap();
            assert!(l.confidence() > 0.8, "conf {} at {peak}°", l.confidence());
            assert!(d > peak * 0.7 && d < peak * 1.2, "learned {d}° for a {peak}° peak");
            assert!((l.grip() - 1.6).abs() < 0.08, "grip {}", l.grip());
            got.push(d);
        }
        let ratio = got[1] / got[0];
        assert!((ratio - 10.0 / 6.0).abs() < 0.08, "{got:?}");
    }
}
