//! Reconstruction of the game's ~60 Hz physics frames into a continuous input
//! for the fixed-rate output loop (see `TelemetryPredictor`).

use super::settings::clampf;
use crate::telemetry::state::{FfbDiscrete, FfbFrame, FfbTelemetry};

/// Cap on forward projection past the newest sample, as a fraction of a frame,
/// so a noisy sample can never be extrapolated into a larger spike.
const INTERP_EXTRAP_MAX_FRAC: f32 = 0.5;
/// After this many frames with no new physics frame the game has paused or
/// stopped sending: hold the last value instead of projecting.
const INTERP_STALE_FRAMES: f32 = 4.0;
/// Physics frames the reconstructor retains. Four gives the cubic a neighbour
/// on both sides of every knot the render time can reach.
const PREDICTOR_FRAMES: usize = 4;
/// Game-clock intervals outside this multiple of the local estimate are treated
/// as a clock reset (lap/session boundary) or a dropped frame; that interval
/// falls back to arrival timing.
const CLOCK_MIN_FRAC: f32 = 0.25;
const CLOCK_MAX_FRAC: f32 = 2.5;
const NOMINAL_FRAME_S: f32 = 1.0 / 60.0;
/// How far behind the newest frame's arrival the wheel is rendered, as a
/// fraction of a frame (~8 ms at 60 Hz). Fixed: it used to be a setting
/// (0.5–1.0), but replayed over real traces a longer delay was WORSE at equal
/// smoothness — a full frame needs ~3–4 ms more total lag to match what
/// Smoothing gets from half a frame (`replay_trace` below) — and no driver ever
/// moved it.
const RENDER_DELAY_FRAC: f32 = 0.5;

/// The curve drawn through the frames. The wheel is always driven by `Cubic`
/// (monotone Hermite: overshoot-free, and C1 over any fixed set of frames —
/// streamed, the newest frame's tangent is re-estimated when the next arrives,
/// so it is smoother than `Linear`, roughness ~2/3 on a real log, rather than
/// kink-free). `Linear` is the original two-frame blend; it used to be a
/// setting and is kept only as the baseline the tests and `replay_trace`
/// measure the cubic against.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(not(test), allow(dead_code))]
enum InterpMode {
    Linear,
    Cubic,
}
/// Channels in `FfbTelemetry` — the reconstructor works on a flat array so one
/// cubic routine serves every channel.
const CHANNELS: usize = 26;

fn channels(t: &FfbTelemetry) -> [f32; CHANNELS] {
    [
        t.lateral_g,
        t.front_slip_angle,
        t.rear_slip_angle,
        t.front_lat_force,
        t.front_lon_force,
        t.front_vert_force,
        t.sideslip,
        t.slip_ratios[0],
        t.slip_ratios[1],
        t.slip_ratios[2],
        t.slip_ratios[3],
        t.front_slip_angles[0],
        t.front_slip_angles[1],
        t.front_lat_forces[0],
        t.front_lat_forces[1],
        t.speed_kmh,
        t.steer,
        t.throttle,
        t.brake,
        t.front_lon_forces[0],
        t.front_lon_forces[1],
        t.front_vert_forces[0],
        t.front_vert_forces[1],
        t.longitudinal_g,
        t.front_wheel_speeds[0],
        t.front_wheel_speeds[1],
    ]
}

fn from_channels(v: [f32; CHANNELS]) -> FfbTelemetry {
    FfbTelemetry {
        lateral_g: v[0],
        front_slip_angle: v[1],
        rear_slip_angle: v[2],
        front_lat_force: v[3],
        front_lon_force: v[4],
        front_vert_force: v[5],
        sideslip: v[6],
        slip_ratios: [v[7], v[8], v[9], v[10]],
        front_slip_angles: [v[11], v[12]],
        front_lat_forces: [v[13], v[14]],
        speed_kmh: v[15],
        steer: v[16],
        throttle: v[17],
        brake: v[18],
        front_lon_forces: [v[19], v[20]],
        front_vert_forces: [v[21], v[22]],
        longitudinal_g: v[23],
        front_wheel_speeds: [v[24], v[25]],
        // Not a channel: codes and counts are taken from the newest frame as
        // they are (see TelemetryPredictor::at), never reconstructed.
        disc: FfbDiscrete::default(),
    }
}

/// `a + (b - a) * f` between the two knots surrounding `t`; past the newest
/// knot the last secant continues (the original projection behaviour).
fn linear_at(ts: &[f32], ys: &[f32], t: f32) -> f32 {
    let n = ts.len();
    if n == 0 || t <= ts[0] {
        return ys.first().copied().unwrap_or(0.0);
    }
    if n == 1 {
        return ys[0];
    }
    let mut k = 0usize;
    while k + 1 < n - 1 && ts[k + 1] < t {
        k += 1;
    }
    let h = ts[k + 1] - ts[k];
    let u = if h.abs() > 1e-9 { (t - ts[k]) / h } else { 0.0 };
    ys[k] + (ys[k + 1] - ys[k]) * u
}

/// Monotone cubic Hermite (Fritsch–Carlson/PCHIP) through the predictor's
/// knots: exact at every knot and never overshooting between them. Over a fixed
/// set of knots it is C1, which is what removes the per-frame slope kink a
/// linear blend leaves behind; streamed, the newest knot's tangent is
/// re-estimated when the next frame arrives, so a little of it comes back (see
/// `TelemetryPredictor`).
///
/// This struct is the half of an evaluation that depends only on the KNOT TIMES
/// and the query point — not on any channel's values. Every one of the CHANNELS
/// is evaluated at the same `ts` and the same `t`, so without it the knot
/// search, the knot spacings, the interior tangent weights and the four Hermite
/// basis coefficients were recomputed for every channel on every output tick,
/// at up to 360 Hz. Build it once, then call `pchip_at_with` per channel.
struct PchipBasis {
    n: usize,
    k: usize,
    /// Spacing of each span: `hs[i] == ts[i + 1] - ts[i]`.
    hs: [f32; PREDICTOR_FRAMES],
    /// Fritsch-Carlson weights for each interior knot.
    w1: [f32; PREDICTOR_FRAMES],
    w2: [f32; PREDICTOR_FRAMES],
    u: f32,
    /// Hermite basis coefficients for ys[k], m[k], ys[k+1], m[k+1].
    b_y0: f32,
    b_m0: f32,
    b_y1: f32,
    b_m1: f32,
}

impl PchipBasis {
    /// `None` when there is nothing to interpolate (no knots, one knot, or a
    /// query at/before the first knot) — the caller answers those directly from
    /// `ys`, exactly as the original single-shot function did.
    fn build(ts: &[f32], t: f32) -> Option<Self> {
        let n = ts.len();
        if n == 0 || n == 1 || t <= ts[0] {
            return None;
        }
        let mut hs = [0.0f32; PREDICTOR_FRAMES];
        for i in 0..n - 1 {
            hs[i] = ts[i + 1] - ts[i];
        }
        let mut w1 = [0.0f32; PREDICTOR_FRAMES];
        let mut w2 = [0.0f32; PREDICTOR_FRAMES];
        for i in 1..n - 1 {
            let h0 = hs[i - 1];
            let h1 = hs[i];
            w1[i] = 2.0 * h1 + h0;
            w2[i] = h1 + 2.0 * h0;
        }
        let mut k = 0usize;
        while k + 1 < n - 1 && ts[k + 1] < t {
            k += 1;
        }
        let h = hs[k];
        let u = if h.abs() > 1e-9 { (t - ts[k]) / h } else { 0.0 };
        let u2 = u * u;
        let u3 = u2 * u;
        Some(Self {
            n,
            k,
            hs,
            w1,
            w2,
            u,
            b_y0: 2.0 * u3 - 3.0 * u2 + 1.0,
            b_m0: (u3 - 2.0 * u2 + u) * h,
            b_y1: -2.0 * u3 + 3.0 * u2,
            b_m1: (u3 - u2) * h,
        })
    }
}

/// Evaluate one channel against a prebuilt basis. The secants, the tangents and
/// the monotonicity limiter are the only parts that genuinely depend on `ys`.
fn pchip_at_with(b: &PchipBasis, ys: &[f32]) -> f32 {
    let n = b.n;
    let mut secant = [0.0f32; PREDICTOR_FRAMES];
    for i in 0..n - 1 {
        let h = b.hs[i];
        secant[i] = if h.abs() > 1e-9 { (ys[i + 1] - ys[i]) / h } else { 0.0 };
    }
    let mut m = [0.0f32; PREDICTOR_FRAMES];
    for i in 1..n - 1 {
        let (s0, s1) = (secant[i - 1], secant[i]);
        if s0 * s1 <= 0.0 {
            m[i] = 0.0;
        } else {
            let (w1, w2) = (b.w1[i], b.w2[i]);
            m[i] = (w1 + w2) / (w1 / s0 + w2 / s1);
        }
    }
    m[0] = secant[0];
    m[n - 1] = secant[n - 2];
    for i in 0..n - 1 {
        let s = secant[i];
        if s.abs() < 1e-12 {
            m[i] = 0.0;
            m[i + 1] = 0.0;
            continue;
        }
        let a = m[i] / s;
        let bb = m[i + 1] / s;
        let q = a * a + bb * bb;
        if q > 9.0 {
            let tau = 3.0 / q.sqrt();
            m[i] = tau * a * s;
            m[i + 1] = tau * bb * s;
        }
    }
    let k = b.k;
    let y = b.b_y0 * ys[k] + b.b_m0 * m[k] + b.b_y1 * ys[k + 1] + b.b_m1 * m[k + 1];
    if b.u > 1.0 {
        let lo = ys[n - 2].min(ys[n - 1]);
        let hi = ys[n - 2].max(ys[n - 1]);
        let d = hi - lo;
        return y.clamp(lo - 0.5 * d, hi + 0.5 * d);
    }
    y.clamp(ys[k].min(ys[k + 1]), ys[k].max(ys[k + 1]))
}

/// Single-shot convenience wrapper: build the basis and evaluate one channel.
///
/// The hot path uses `PchipBasis::build` once and `pchip_at_with` per channel
/// instead, so nothing in the engine calls this — but it composes exactly those
/// two pieces, which is what lets the unit tests exercise the real reconstruction
/// without reproducing the per-tick plumbing. Test-only, so it isn't compiled in.
#[cfg(test)]
fn pchip_at(ts: &[f32], ys: &[f32], t: f32) -> f32 {
    match PchipBasis::build(ts, t) {
        None => {
            if ts.is_empty() {
                0.0
            } else {
                ys[0]
            }
        }
        Some(b) => pchip_at_with(&b, ys),
    }
}

#[derive(Clone, Copy, Default)]
struct PredictorSample {
    ch: [f32; CHANNELS],
    /// The frame's codes and counts, carried through untouched.
    disc: FfbDiscrete,
    session_time: Option<f32>,
    arrival_s: f64,
    span: f32,
}

/// Turns the game's ~60 Hz physics frames into a continuous input for the
/// fixed-rate output loop.
///
/// The loop already runs faster than the game (see `ffb_thread`), but without
/// this every input it read was a value that changed once per packet and was
/// then held. A low-pass turns those steps into a curve, but leaves a KINK in
/// its slope at every packet boundary — jerk, which a direct-drive base reads as
/// grain, worst at centre where the useful force is smallest. An overshoot-free
/// cubic through the four most recent frames takes most of that out: on a real
/// 60 Hz tyre log the rendered input's roughness (RMS second difference) is
/// about two thirds of a linear blend's at the default half-frame delay.
///
/// What it cannot do, and why the rest is left to the smoother:
/// - The render point sits half a frame (`RENDER_DELAY_FRAC`) behind the newest
///   frame's ARRIVAL, so the second half of every frame is projected past the
///   newest knot (capped at half a frame), and when the next frame lands the
///   curve is redrawn through it: the input steps by the projection's error at
///   every packet. A full frame's delay would always interpolate and lose that
///   step, for another half frame (~8 ms) of lag — measured, a worse trade than
///   Smoothing.
/// - The newest knot's tangent is a one-sided secant until the next frame gives
///   it a neighbour, so even when interpolating, the slope there is re-estimated
///   once per packet: the curve is C1 over any fixed set of knots, not across
///   the stream.
/// - The game's session clock spaces the knots, so arrival jitter cannot bend
///   the curve's shape; but the render clock is anchored to each packet's
///   arrival, so jitter moves the phase by its own size (measured sd ~0.7 ms on
///   a 16.9 ms frame — negligible).
///
/// Six alternatives were replayed against real logs (`replay_trace` below); the
/// only one that did better was a different SMOOTHER, offered as
/// `smootherShape` — not a different reconstruction.
pub(super) struct TelemetryPredictor {
    ring: [PredictorSample; PREDICTOR_FRAMES],
    head: usize,
    count: usize,
    /// Arrival-time interval estimate, used when the game clock is absent
    /// (demo) or unusable (a lap/session boundary, dropped frame).
    span_lp: f32,
    /// Did the newest interval come from the game clock?
    pub(super) game_clock: bool,
}

impl TelemetryPredictor {
    pub(super) fn new() -> TelemetryPredictor {
        TelemetryPredictor {
            ring: [PredictorSample::default(); PREDICTOR_FRAMES],
            head: PREDICTOR_FRAMES - 1,
            count: 0,
            span_lp: 0.0,
            game_clock: false,
        }
    }

    /// Record a freshly parsed physics frame. Returns how long that frame
    /// lasted (s) — the game clock's interval while it is trusted, the arrival
    /// estimate otherwise — which is the tyre learner's weight for its sample.
    pub(super) fn push(&mut self, frame: &FfbFrame) -> f32 {
        let mut span = 0.0f32;
        let mut game = false;
        if self.count > 0 {
            let newest = &self.ring[self.head];
            let arrival = (frame.arrival_s - newest.arrival_s) as f32;
            if arrival > 1e-4 && arrival < 0.5 {
                self.span_lp = if self.span_lp <= 1e-4 {
                    arrival
                } else {
                    self.span_lp * 0.8 + arrival * 0.2
                };
            }
            let nominal = if self.span_lp > 1e-4 { self.span_lp } else { NOMINAL_FRAME_S };
            if let (Some(t_new), Some(t_old)) = (frame.session_time, newest.session_time) {
                let dt = t_new - t_old;
                if dt > CLOCK_MIN_FRAC * nominal && dt < CLOCK_MAX_FRAC * nominal {
                    span = dt;
                    game = true;
                }
            }
            if !game {
                span = self.span_lp;
            }
        }
        self.game_clock = game;
        self.head = (self.head + 1) % PREDICTOR_FRAMES;
        self.ring[self.head] = PredictorSample {
            ch: channels(&frame.telem),
            disc: frame.telem.disc,
            session_time: frame.session_time,
            arrival_s: frame.arrival_s,
            span,
        };
        self.count = (self.count + 1).min(PREDICTOR_FRAMES);
        // A pause or a dropped stretch never weights one sample as many frames:
        // past the first frame the span is always a frame-sized estimate.
        clampf(if span > 1e-4 { span } else { NOMINAL_FRAME_S }, 0.002, 0.1)
    }

    /// The input to drive the wheel with at monotonic time `now_s`: the cubic,
    /// half a frame behind.
    pub(super) fn at(&self, now_s: f64) -> FfbTelemetry {
        self.at_with(now_s, InterpMode::Cubic, RENDER_DELAY_FRAC)
    }

    /// `at` with the curve and the delay chosen — for the measurements that
    /// compare against the alternatives.
    fn at_with(&self, now_s: f64, mode: InterpMode, delay_frac: f32) -> FfbTelemetry {
        if self.count == 0 {
            return FfbTelemetry::default();
        }
        let newest = &self.ring[self.head];
        // Codes and counts ride along from the newest frame, whatever the
        // reconstruction does with the measurements.
        let with_disc = |ch: [f32; CHANNELS]| {
            let mut t = from_channels(ch);
            t.disc = newest.disc;
            t
        };
        if self.count == 1 {
            return with_disc(newest.ch);
        }
        let span = if newest.span > 1e-4 { newest.span } else { self.span_lp };
        if span <= 1e-4 {
            return with_disc(newest.ch);
        }
        let age = ((now_s - newest.arrival_s) as f32).max(0.0);
        if age > span * INTERP_STALE_FRAMES {
            return with_disc(newest.ch);
        }

        let delay = span * clampf(delay_frac, 0.0, 1.0);
        let mut t_rel = age - delay;
        let lead_cap = span * INTERP_EXTRAP_MAX_FRAC;
        if t_rel > lead_cap {
            t_rel = lead_cap;
        }

        let n = self.count;
        let mut chs = [[0.0f32; CHANNELS]; PREDICTOR_FRAMES];
        for i in 0..n {
            let j = n - 1 - i;
            chs[i] = self.ring[(self.head + PREDICTOR_FRAMES - j) % PREDICTOR_FRAMES].ch;
        }
        let mut ts = [0.0f32; PREDICTOR_FRAMES];
        for i in (0..n - 1).rev() {
            let j = n - 2 - i;
            let newer = &self.ring[(self.head + PREDICTOR_FRAMES - j) % PREDICTOR_FRAMES];
            ts[i] = ts[i + 1] - newer.span.max(1e-4);
        }
        if t_rel < ts[0] {
            t_rel = ts[0];
        }

        // Built ONCE for all channels — they share `ts` and `t_rel`, and this is
        // the knot search plus the Hermite basis, i.e. most of the per-call work.
        let basis = if mode == InterpMode::Linear {
            None
        } else {
            PchipBasis::build(&ts[..n], t_rel)
        };
        let mut out = [0.0f32; CHANNELS];
        for c in 0..CHANNELS {
            let mut ys = [0.0f32; PREDICTOR_FRAMES];
            for i in 0..n {
                ys[i] = chs[i][c];
            }
            out[c] = if mode == InterpMode::Linear {
                linear_at(&ts[..n], &ys[..n], t_rel)
            } else if let Some(b) = &basis {
                pchip_at_with(b, &ys[..n])
            } else {
                // Degenerate (no knots / one knot / query at or before the first):
                // the same answer pchip_at gives, without rebuilding the basis.
                ys[0]
            };
        }
        with_disc(out)
    }
}

#[cfg(test)]
mod tests {
    use super::{channels, from_channels, pchip_at, FfbFrame, InterpMode, TelemetryPredictor};
    use crate::telemetry::state::FfbTelemetry;

    fn telem(lat: f32) -> FfbTelemetry {
        FfbTelemetry { front_lat_force: lat, ..Default::default() }
    }

    fn frame(arrival_s: f64, lat: f32) -> FfbFrame {
        FfbFrame { seq: 0, telem: telem(lat), session_time: None, frame_identifier: 0, arrival_s }
    }

    fn frame_at(session_time: f32, arrival_s: f64, lat: f32) -> FfbFrame {
        FfbFrame {
            seq: 0,
            telem: telem(lat),
            session_time: Some(session_time),
            frame_identifier: 0,
            arrival_s,
        }
    }

    #[test]
    fn predictor_holds_until_a_second_frame_arrives() {
        let p = TelemetryPredictor::new();
        assert_eq!(p.at(0.0).front_lat_force, 0.0);

        let mut p = TelemetryPredictor::new();
        p.push(&frame(0.000, 7.0));
        // One frame is not enough to know a velocity — the value is held as-is.
        assert_eq!(p.at(0.008).front_lat_force, 7.0);
    }

    /// The whole point of the predictor: between two frames the wheel is driven
    /// by an interpolated (and, past the newest frame, projected) value, not by
    /// the held sample. With only two frames the monotone cubic degenerates to
    /// the same line the old blend drew, so the original expectations stand.
    #[test]
    fn predictor_interpolates_and_projects_between_frames() {
        let mut p = TelemetryPredictor::new();
        p.push(&frame(0.000, 0.0));
        p.push(&frame(0.016, 10.0));

        // Half a frame of delay renders the midpoint of the two frames.
        let mid = p.at(0.016);
        assert!((mid.front_lat_force - 5.0).abs() < 1e-3, "mid was {}", mid.front_lat_force);
        // A full frame on renders the newest sample.
        let at_last = p.at(0.024);
        assert!((at_last.front_lat_force - 10.0).abs() < 1e-3, "at_last was {}", at_last.front_lat_force);
        // Another half frame projects half a step past it (capped there).
        let projected = p.at(0.032);
        assert!((projected.front_lat_force - 15.0).abs() < 1e-3, "projected was {}", projected.front_lat_force);
        // ...and no further however long we wait within the stale window.
        let capped = p.at(0.048);
        assert!((capped.front_lat_force - 15.0).abs() < 1e-3, "capped was {}", capped.front_lat_force);
    }

    #[test]
    fn predictor_holds_when_the_stream_goes_stale() {
        let mut p = TelemetryPredictor::new();
        p.push(&frame(0.000, 0.0));
        p.push(&frame(0.016, 10.0));
        let held = p.at(0.096);
        assert!((held.front_lat_force - 10.0).abs() < 1e-3, "held was {}", held.front_lat_force);
    }

    /// The braking-weight damper differences `steer` every tick. If `steer` were
    /// held between packets that difference was a 60 Hz spike train (the full
    /// frame's movement divided by one tick) — felt as grain under braking. The
    /// predictor makes `steer` a ramp, so the difference is a real velocity.
    #[test]
    fn predictor_ramps_steer_so_its_velocity_is_real() {
        let mut a = FfbTelemetry::default();
        a.steer = 0.0;
        let mut b = FfbTelemetry::default();
        b.steer = 0.1;
        let mut p = TelemetryPredictor::new();
        p.push(&FfbFrame { seq: 0, telem: a, session_time: None, frame_identifier: 0, arrival_s: 0.000 });
        p.push(&FfbFrame { seq: 0, telem: b, session_time: None, frame_identifier: 0, arrival_s: 0.016 });
        let s1 = p.at(0.016).steer;
        let s2 = p.at(0.024).steer;
        assert!(s2 > s1, "steer must ramp between frames, got {s1} then {s2}");
        assert!((s2 - s1) > 1e-3, "ramp was flat: {s1} -> {s2}");
    }

    /// Arrival jitter must not move the knots: the game's session clock gives
    /// the exact spacing, so the rendered midpoint is the same as if the
    /// packets had landed evenly.
    #[test]
    fn predictor_spaces_knots_by_the_game_clock_not_arrival_jitter() {
        let mut p = TelemetryPredictor::new();
        p.push(&frame_at(0.0000, 0.000, 0.0));
        p.push(&frame_at(0.0167, 0.020, 16.7));
        p.push(&frame_at(0.0333, 0.040, 33.3));
        assert!(p.game_clock, "the game clock should have been trusted");
        let mid = p.at(0.040).front_lat_force;
        assert!((mid - 25.0).abs() < 0.2, "expected the game-clock midpoint, got {mid}");
    }

    /// A lap/session boundary makes the session clock jump; that interval must
    /// fall back to arrival time rather than treating the jump as one frame.
    #[test]
    fn predictor_falls_back_to_arrival_when_the_session_clock_resets() {
        let mut p = TelemetryPredictor::new();
        p.push(&frame_at(10.0000, 0.000, 0.0));
        p.push(&frame_at(10.0160, 0.016, 10.0));
        p.push(&frame_at(0.0000, 0.032, 20.0));
        assert!(!p.game_clock, "a reset clock must not be trusted");
        let mid = p.at(0.032).front_lat_force;
        assert!((mid - 15.0).abs() < 1e-3, "expected the arrival midpoint, got {mid}");
    }

    /// The reason for the cubic: on a 60 Hz-sampled signal the reconstruction
    /// error at 5 Hz is measurably smaller than a linear blend's, which is the
    /// grain the smoothing filter was having to bury. PCHIP trades some raw
    /// accuracy for its no-overshoot guarantee, so the margin is ~2.6× rather
    /// than an ideal-spline's much larger one.
    #[test]
    fn cubic_reconstruction_beats_linear_on_a_sampled_sine() {
        let mut p = TelemetryPredictor::new();
        let hz = 60.0f64;
        let freq = 5.0f64;
        let frames = 30usize;
        for i in 0..frames {
            let t = i as f64 / hz;
            let v = (2.0 * std::f64::consts::PI * freq * t).sin() as f32;
            p.push(&frame_at(t as f32, t, v));
        }
        let newest_t = (frames - 1) as f64 / hz;
        let (mut lin_err, mut cub_err) = (0.0f64, 0.0f64);
        for i in 0..20 {
            let age = i as f64 * (0.5 / hz) / 20.0;
            let t_rel = age - 0.5 / hz;
            let truth = (2.0 * std::f64::consts::PI * freq * (newest_t + t_rel)).sin();
            let lin = (p.at_with(newest_t + age, InterpMode::Linear, 0.5).front_lat_force as f64 - truth).abs();
            let cub = (p.at(newest_t + age).front_lat_force as f64 - truth).abs();
            lin_err = lin_err.max(lin);
            cub_err = cub_err.max(cub);
        }
        assert!(cub_err * 2.0 < lin_err, "cubic {cub_err} vs linear {lin_err}");
    }

    #[test]
    fn pchip_reproduces_a_line_exactly() {
        let ts = [0.0f32, 0.016, 0.032, 0.048];
        let ys = [0.0f32, 1.6, 3.2, 4.8];
        for i in 0..=48 {
            let t = i as f32 * 0.001;
            let y = pchip_at(&ts, &ys, t);
            assert!((y - 100.0 * t).abs() < 1e-3, "t={t} y={y}");
        }
    }

    #[test]
    fn pchip_never_overshoots_between_knots() {
        let ts = [0.0f32, 0.016, 0.032, 0.048];
        let ys = [0.0f32, 0.0, 1.0, 1.0];
        let mut t = 0.0f32;
        while t <= 0.048 {
            let y = pchip_at(&ts, &ys, t);
            assert!((0.0..=1.0).contains(&y), "overshoot at {t}: {y}");
            t += 0.0005;
        }
    }

    /// A linear blend had a slope jump at every knot (here 50/s against 10/s);
    /// the cubic is C1, which is the whole point.
    #[test]
    fn pchip_slope_is_continuous_at_a_knot() {
        let ts = [0.0f32, 0.02, 0.04, 0.06];
        let ys = [0.0f32, 1.0, 1.2, 3.0];
        let e = 1e-5f32;
        let left = (pchip_at(&ts, &ys, 0.04) - pchip_at(&ts, &ys, 0.04 - e)) / e;
        let right = (pchip_at(&ts, &ys, 0.04 + e) - pchip_at(&ts, &ys, 0.04)) / e;
        assert!((left - right).abs() < 0.5, "slope jumps: {left} vs {right}");
    }

    #[test]
    fn channel_mapping_round_trips() {
        let mut t = FfbTelemetry::default();
        t.lateral_g = 1.0;
        t.front_slip_angle = 2.0;
        t.rear_slip_angle = 3.0;
        t.front_lat_force = 4.0;
        t.front_lon_force = 5.0;
        t.front_vert_force = 6.0;
        t.sideslip = 7.0;
        t.slip_ratios = [8.0, 9.0, 10.0, 11.0];
        t.front_slip_angles = [12.0, 13.0];
        t.front_lat_forces = [14.0, 15.0];
        t.speed_kmh = 16.0;
        t.steer = 17.0;
        t.throttle = 18.0;
        t.brake = 19.0;
        t.front_lon_forces = [20.0, 21.0];
        t.front_vert_forces = [22.0, 23.0];
        t.longitudinal_g = 24.0;
        t.front_wheel_speeds = [25.0, 26.0];
        let c = channels(&t);
        // Every channel distinct and every value present: a field dropped from
        // either side of the mapping shows up here, not as a dead input.
        let mut sorted = c.to_vec();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
        assert_eq!(sorted, (1..=26).map(|v| v as f32).collect::<Vec<_>>());
        assert_eq!(channels(&from_channels(c)), c);
    }

    /// Codes and counts are never reconstructed: whatever the cubic does between
    /// frames, the surface under the wheels and the gear are the newest frame's.
    #[test]
    fn discrete_values_come_from_the_newest_frame_untouched() {
        use crate::telemetry::state::FfbDiscrete;
        let at = |surface: [u8; 4], gear: i8| {
            let mut t = telem(0.0);
            t.disc = FfbDiscrete { surface, gear, ..Default::default() };
            t
        };
        let mut p = TelemetryPredictor::new();
        p.push(&FfbFrame { seq: 1, telem: at([0, 0, 1, 1], 3), session_time: None, frame_identifier: 0, arrival_s: 0.000 });
        p.push(&FfbFrame { seq: 2, telem: at([0, 0, 4, 4], 4), session_time: None, frame_identifier: 0, arrival_s: 0.016 });
        // Half way between the two frames: no surface 2 or 3, no gear 3.5.
        let mid = p.at(0.016);
        assert_eq!((mid.disc.surface, mid.disc.gear), ([0, 0, 4, 4], 4));
    }

    /// Frames arriving one at a time with jitter — the case the fixed-knot
    /// tests above cannot see. Waiting a whole frame (delay 1.0) always
    /// interpolates, so the input is both far smoother and closer to the truth
    /// than the default half frame, which projects the second half of every
    /// frame and redraws the curve when the next one lands.
    #[test]
    fn streaming_reconstruction_trades_half_a_frame_of_lag_for_smoothness() {
        let truth = |t: f64| 10.0 * (2.0 * std::f64::consts::PI * 3.0 * t).sin() + 4.0 * (2.0 * std::f64::consts::PI * 7.0 * t).sin();
        let run = |mode: InterpMode, delay: f32| {
            let mut p = TelemetryPredictor::new();
            let (hz, frame) = (360.0f64, 1.0 / 59.3);
            let mut rng = 7u32;
            let mut next = 0usize;
            let mut arrival = 0.0f64;
            let (mut ys, mut errs) = (Vec::new(), Vec::new());
            for k in 0..(2.0 * hz) as usize {
                let now = k as f64 / hz;
                while arrival <= now {
                    let st = next as f64 * frame;
                    p.push(&frame_at(st as f32, arrival, truth(st) as f32));
                    next += 1;
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    let jitter = ((rng >> 8) as f64 / (1u32 << 24) as f64 - 0.5) * 0.002;
                    arrival = next as f64 * frame + 0.001 + jitter;
                }
                if k as f64 > 0.2 * hz {
                    let y = p.at_with(now, mode, delay).front_lat_force as f64;
                    ys.push(y);
                    // What it should be rendering: the signal `delay` of a frame
                    // before the newest frame's arrival plus the age since.
                    errs.push((y - truth(now - 0.001 - delay as f64 * frame)).abs());
                }
            }
            let rough = (ys.windows(3).map(|w| (w[2] - 2.0 * w[1] + w[0]).powi(2)).sum::<f64>() / ys.len() as f64).sqrt();
            let err = errs.iter().cloned().fold(0.0, f64::max);
            (rough, err)
        };
        let (lin, lin_err) = run(InterpMode::Linear, 0.5);
        let (half, half_err) = run(InterpMode::Cubic, 0.5);
        let (full, full_err) = run(InterpMode::Cubic, 1.0);
        // On a clean synthetic signal the half-frame cubic and the linear blend
        // come out close (here the linear is a touch smoother); on the game's
        // real force the cubic is clearly smoother — see `replay_trace`.
        assert!(full < half * 0.5 && full < lin * 0.5, "roughness: full {full}, half {half}, linear {lin}");
        assert!(full_err < half_err && full_err < lin_err, "error: full {full_err}, half {half_err}, linear {lin_err}");
    }
}

/// Replays a real exported trace's tyre log through the reconstruction and both
/// torque smoothers, and prints what each design costs in lag for the
/// smoothness the default gets — the table CLAUDE.md quotes. Not a test of
/// anything; run it by hand on an Export trace file:
///
/// `FFB_TRACE=<path.json> cargo test --lib -- --ignored replay_trace --nocapture`
#[cfg(test)]
mod replay {
    use super::{InterpMode, TelemetryPredictor};
    use crate::ffb::filters::TorqueSmoother;
    use crate::ffb::settings::SmootherShape;
    use crate::telemetry::state::{FfbFrame, FfbTelemetry};

    /// The force the base torque follows (Classic), per output tick, over each
    /// driven stretch of the log (a gap of over 0.25 s starts a new one).
    fn render(frames: &[(f64, Option<f32>, f32)], hz: f64, mode: InterpMode, delay: f32) -> Vec<Vec<f32>> {
        let mut out = Vec::new();
        let mut i = 0;
        while i < frames.len() {
            let mut j = i + 1;
            while j < frames.len() && frames[j].0 - frames[j - 1].0 < 0.25 {
                j += 1;
            }
            let run = &frames[i..j];
            let mut p = TelemetryPredictor::new();
            let mut k = 0;
            let mut ys = Vec::new();
            let mut now = run[0].0;
            while now < run[run.len() - 1].0 {
                while k < run.len() && run[k].0 <= now {
                    let (arrival_s, session_time, lat) = run[k];
                    let telem = FfbTelemetry { front_lat_force: lat, ..Default::default() };
                    p.push(&FfbFrame { seq: k as u64 + 1, telem, session_time, frame_identifier: 0, arrival_s });
                    k += 1;
                }
                ys.push(p.at_with(now, mode, delay).front_lat_force / 12000.0);
                now += 1.0 / hz;
            }
            if ys.len() as f64 > hz {
                out.push(ys);
            }
            i = j;
        }
        out
    }

    /// RMS second derivative (full scale / s²) of the smoothed output, skipping
    /// each stretch's first half second while the filter fills.
    fn roughness(stretches: &[Vec<f32>], hz: f64, tau: f32, shape: SmootherShape) -> f64 {
        let dt = (1.0 / hz) as f32;
        let (mut sum, mut n) = (0.0f64, 0usize);
        for ys in stretches {
            let mut f = TorqueSmoother::default();
            let out: Vec<f32> = ys.iter().map(|&u| f.step(u, tau, dt, shape)).collect();
            for w in out[(hz / 2.0) as usize..].windows(3) {
                sum += ((w[2] - 2.0 * w[1] + w[0]) as f64 * hz * hz).powi(2);
                n += 1;
            }
        }
        (sum / n.max(1) as f64).sqrt()
    }

    /// The tau at which `shape` is exactly as rough as `target` (bisection; the
    /// roughness falls monotonically with tau).
    fn matched_tau(stretches: &[Vec<f32>], hz: f64, shape: SmootherShape, target: f64) -> f32 {
        let (mut lo, mut hi) = (0.0005f32, 0.08f32);
        for _ in 0..40 {
            let mid = 0.5 * (lo + hi);
            if roughness(stretches, hz, mid, shape) > target {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        0.5 * (lo + hi)
    }

    /// How far the smoother's output trails a ramp at the tick it is emitted —
    /// measured, because the two-pole's comes out a little over `tau` at low
    /// output rates (its cascade is semi-implicit, not an exact hold).
    fn ramp_lag(hz: f64, tau: f32, shape: SmootherShape) -> f64 {
        let mut f = TorqueSmoother::default();
        let n = (hz * (0.5 + 20.0 * tau as f64)) as usize;
        let mut y = 0.0f32;
        for k in 0..n {
            y = f.step((k as f64 / hz) as f32, tau, (1.0 / hz) as f32, shape);
        }
        n as f64 / hz - y as f64
    }

    #[test]
    #[ignore]
    fn replay_trace() {
        let Ok(path) = std::env::var("FFB_TRACE") else {
            println!("set FFB_TRACE to an exported trace (.json)");
            return;
        };
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let tyre = v["tyre"].as_array().expect("no tyre log in this trace");
        let frames: Vec<(f64, Option<f32>, f32)> = tyre
            .iter()
            .map(|s| {
                let fy = &s["fy"];
                let lat = fy[0].as_f64().unwrap_or(0.0) + fy[1].as_f64().unwrap_or(0.0);
                (s["t"].as_f64().unwrap(), s["st"].as_f64().map(|x| x as f32), lat as f32)
            })
            .collect();
        let mut spans: Vec<f64> = frames.windows(2).map(|w| w[1].0 - w[0].0).filter(|d| *d > 0.002 && *d < 0.1).collect();
        spans.sort_by(f64::total_cmp);
        let frame_s = spans[spans.len() / 2];
        let clock = if frames.iter().any(|f| f.1.is_some()) { "game clock" } else { "arrival times (trace predates `st`)" };
        println!("{path}\n{} frames, median frame {:.2} ms ({:.1} Hz), knots on {clock}", frames.len(), frame_s * 1e3, 1.0 / frame_s);
        let tau0 = 0.15 * 0.08; // the default Smoothing
        let designs = [
            ("PCHIP 1/2 frame + two-pole (default)", InterpMode::Cubic, 0.5f32, SmootherShape::TwoPole),
            ("PCHIP 1/2 frame + Bessel", InterpMode::Cubic, 0.5, SmootherShape::Bessel),
            ("Linear 1/2 frame + two-pole", InterpMode::Linear, 0.5, SmootherShape::TwoPole),
            ("PCHIP 1 frame + two-pole", InterpMode::Cubic, 1.0, SmootherShape::TwoPole),
            ("PCHIP 1 frame + Bessel", InterpMode::Cubic, 1.0, SmootherShape::Bessel),
        ];
        for hz in [200.0, 360.0] {
            let base = render(&frames, hz, InterpMode::Cubic, 0.5);
            let target = roughness(&base, hz, tau0, SmootherShape::TwoPole);
            println!("\n{hz} Hz — lag each design needs to be as smooth as the default (roughness {target:.1}):");
            for (name, mode, delay, shape) in designs {
                let ys = render(&frames, hz, mode, delay);
                let raw = roughness(&ys, hz, 0.0, shape);
                let tau = matched_tau(&ys, hz, shape, target);
                let at_default = roughness(&ys, hz, tau0, shape);
                println!(
                    "  {name:<38} raw {raw:>8.1}  at Smoothing 0.15 {at_default:>7.1}  matched: smoothing {:.3}, lag {:.1} ms",
                    tau / 0.08,
                    (delay as f64 * frame_s + ramp_lag(hz, tau, shape)) * 1e3,
                );
            }
        }
    }
}
