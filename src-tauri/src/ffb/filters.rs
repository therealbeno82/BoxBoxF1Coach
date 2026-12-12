//! Smoothing filters for the FFB output loop. Every one is stepped with an
//! exact zero-order-hold coefficient, so its time constant means the same
//! thing at any output rate the loop free-runs at.

use super::settings::{clampf, SmootherShape};

/// First-order EMA coefficient for a step `dt` at time constant `tau`. This is
/// the exact zero-order-hold discretisation (`1 - e^(-dt/tau)`), so a filter
/// stepped at 60 Hz and one stepped at 360 Hz have the SAME effective time
/// constant and land in the same place after the same wall time. The cheaper
/// `dt/(tau+dt)` is only first-order accurate — its time constant drifts with
/// the tick rate, which is exactly what free-running the output loop exposes.
#[inline]
pub(super) fn ema_alpha(dt: f32, tau: f32) -> f32 {
    if tau > 1e-5 {
        clampf(1.0 - (-dt / tau).exp(), 0.0, 1.0)
    } else {
        1.0
    }
}

/// The torque smoother (`smootherShape`). Both shapes trail a slow signal by
/// the same `tau`, so `smoothing` means the same lag in either; they differ
/// above it.
///
/// - **Two-pole**: two identical poles of `tau/2`, critically damped, so a step
///   never overshoots; H = 1 / (1 + s·tau/2)². The second pole reads the first
///   one's NEW value each tick, which happens to cancel the half tick of lag
///   that holding the input over a tick adds — so it trails by `tau` at the
///   tick it is emitted.
/// - **Bessel** (second order): H = 1 / (tau²s²/3 + tau·s + 1), poles at
///   (−3 ± j√3) / (2·tau). Maximally flat group delay, so it passes the force
///   with the least shape distortion for its rolloff; at the game's 60 Hz frame
///   rate and its harmonics it attenuates ~20-25% more than the two-pole at the
///   same `tau`, for a 0.43% step overshoot. Its state is stepped with the
///   EXACT zero-order hold of its state equation (x ← [u, 0] + Φ(dt)·(x −
///   [u, 0])) — the same rate-independence `ema_alpha` gives the single poles —
///   and the value emitted is that exact trajectory read half a tick ahead,
///   which hands back the half tick the hold costs and puts it level with the
///   two-pole's lag.
#[derive(Clone, Copy, Default)]
pub(super) struct TorqueSmoother {
    /// Two-pole: the first pole. Bessel: the state's position.
    a: f32,
    /// Two-pole: the second pole. Bessel: the state's rate (1/s).
    b: f32,
    /// What the smoother emits.
    out: f32,
    shape: SmootherShape,
}

/// Bessel-2 state transition over `h` seconds, applied to the state's offset
/// from its equilibrium (`ey` = position − input, `ev` = rate):
/// Φ(h) = e^(−σh)·[cos(ωh)·I + sin(ωh)/ω·(A + σI)] for
/// A = [[0, 1], [−3/tau², −3/tau]], where σ = 3/(2·tau), ω = √3/(2·tau) and
/// σ² + ω² = 3/tau².
#[inline]
fn bessel_advance(ey: f32, ev: f32, tau: f32, h: f32) -> (f32, f32) {
    let sigma = 1.5 / tau;
    let omega = 0.75f32.sqrt() / tau;
    let e = (-sigma * h).exp();
    let (sn, cs) = (omega * h).sin_cos();
    let s = sn / omega;
    (
        e * ((cs + sigma * s) * ey + s * ev),
        e * ((cs - sigma * s) * ev - (sigma * sigma + omega * omega) * s * ey),
    )
}

impl TorqueSmoother {
    /// At rest on `v` with nothing in flight: a release (0) or a test force.
    pub(super) fn seed(&mut self, v: f32) {
        self.a = v;
        self.b = if self.shape == SmootherShape::Bessel { 0.0 } else { v };
        self.out = v;
    }

    pub(super) fn step(&mut self, u: f32, tau: f32, dt: f32, shape: SmootherShape) -> f32 {
        if shape != self.shape {
            // The two keep different state; carry the output across, at rest,
            // so switching shape mid-corner cannot step the wheel.
            self.shape = shape;
            self.seed(self.out);
        }
        match shape {
            SmootherShape::TwoPole => {
                let a = ema_alpha(dt, tau * 0.5);
                self.a += a * (u - self.a);
                self.b += a * (self.a - self.b);
                self.out = self.b;
            }
            SmootherShape::Bessel => {
                if tau <= 1e-5 {
                    self.seed(u);
                    return u;
                }
                let (ey, ev) = bessel_advance(self.a - u, self.b, tau, dt);
                self.a = u + ey;
                self.b = ev;
                self.out = u + bessel_advance(ey, ev, tau, 0.5 * dt).0;
            }
        }
        self.out
    }
}

#[cfg(test)]
mod tests {
    use super::{ema_alpha, SmootherShape, TorqueSmoother};

    /// The output loop free-runs at whatever `ffb_update_hz` the driver picks, so
    /// every smoother has to close the same fraction of its gap over the same
    /// wall time regardless of tick rate — otherwise raising the rate silently
    /// retunes the CLIP meter (and the torque smoothing) instead of just making
    /// them finer. This is the property the fixed-rate reclock depends on.
    #[test]
    fn ema_is_rate_independent_over_the_same_wall_time() {
        let tau = 0.40;
        let run = |hz: f32| {
            let dt = 1.0 / hz;
            let steps = (0.5 * hz) as usize; // exactly 0.5 s of wall time
            let mut v = 0.0_f32;
            for _ in 0..steps {
                v += ema_alpha(dt, tau) * (1.0 - v);
            }
            v
        };
        let exact = 1.0 - (-0.5_f32 / tau).exp();
        let slow = run(60.0);
        let fast = run(360.0);
        assert!((slow - exact).abs() < 1e-3, "60 Hz: {slow} vs {exact}");
        assert!((fast - exact).abs() < 1e-3, "360 Hz: {fast} vs {exact}");
        assert!((fast - slow).abs() < 1e-3, "60 Hz {slow} != 360 Hz {fast}");
    }

    #[test]
    fn ema_with_no_time_constant_is_a_passthrough() {
        assert_eq!(ema_alpha(1.0 / 360.0, 0.0), 1.0);
    }

    /// Torque now runs through two identical poles (see `compute`): critically
    /// damped, so a step approaches the target monotonically with no overshoot —
    /// overshoot in a wheel force is a kick that wasn't in the data.
    #[test]
    fn two_pole_torque_smoothing_has_no_overshoot() {
        let tau = 0.02;
        let dt = 1.0 / 200.0;
        let a = ema_alpha(dt, tau * 0.5);
        let (mut s1, mut s2, mut prev) = (0.0_f32, 0.0_f32, 0.0_f32);
        for _ in 0..300 {
            s1 += a * (1.0 - s1);
            s2 += a * (s1 - s2);
            assert!(s2 >= prev - 1e-6, "overshoot: {s2} after {prev}");
            prev = s2;
        }
        assert!((s2 - 1.0).abs() < 0.02, "did not converge: {s2}");
    }

    /// The default shape is the original cascade, bit for bit.
    #[test]
    fn the_two_pole_smoother_is_the_original_cascade_exactly() {
        let (tau, dt) = (0.012f32, 1.0 / 200.0);
        let a = ema_alpha(dt, tau * 0.5);
        let (mut s1, mut s2) = (0.0f32, 0.0f32);
        let mut f = TorqueSmoother::default();
        for k in 0..500 {
            let u = (k as f32 * 0.07).sin() + if k > 250 { 0.3 } else { 0.0 };
            s1 += a * (u - s1);
            s2 += a * (s1 - s2);
            assert_eq!(f.step(u, tau, dt, SmootherShape::TwoPole), s2);
        }
    }

    /// The Bessel's continuous step response at `t`.
    fn bessel_step_at(tau: f32, t: f32) -> f32 {
        let (sigma, omega) = (1.5 / tau, 0.75f32.sqrt() / tau);
        1.0 - (-sigma * t).exp() * ((omega * t).cos() + sigma / omega * (omega * t).sin())
    }

    #[test]
    fn the_bessel_smoother_settles_on_its_input_with_under_half_a_percent_overshoot() {
        let mut f = TorqueSmoother::default();
        let (mut peak, mut y) = (0.0f32, 0.0f32);
        for _ in 0..180 {
            y = f.step(1.0, 0.012, 1.0 / 360.0, SmootherShape::Bessel);
            peak = peak.max(y);
        }
        assert!((y - 1.0).abs() < 1e-4, "DC gain: settled at {y}");
        assert!(peak > 1.0 && peak < 1.005, "overshoot {}", peak - 1.0);
        let mut f = TorqueSmoother::default();
        for _ in 0..180 {
            let y = f.step(1.0, 0.012, 1.0 / 360.0, SmootherShape::TwoPole);
            assert!(y <= 1.0 + 1e-6, "the two-pole must not overshoot: {y}");
        }
    }

    /// Exact discretisation: at the slowest and the fastest output rate alike,
    /// every emitted value is the continuous filter's response — read half a
    /// tick ahead, as documented — so the rate changes nothing but the grid.
    #[test]
    fn the_bessel_smoother_is_the_continuous_filter_at_any_rate() {
        let tau = 0.012f32;
        for hz in [60.0f32, 200.0, 360.0] {
            let dt = 1.0 / hz;
            let mut f = TorqueSmoother::default();
            for k in 1..=(0.1 * hz) as usize {
                let y = f.step(1.0, tau, dt, SmootherShape::Bessel);
                let want = bessel_step_at(tau, (k as f32 + 0.5) * dt);
                assert!((y - want).abs() < 2e-5, "{hz} Hz tick {k}: {y} vs {want}");
            }
        }
    }

    /// Both shapes trail a ramp by `tau` at the tick they emit — the same lag
    /// for the same Smoothing — and the Bessel buries a 60 Hz ripple better.
    #[test]
    fn both_shapes_have_the_same_lag_and_the_bessel_rolls_off_harder() {
        let (tau, hz) = (0.012f32, 360.0f32);
        for shape in [SmootherShape::TwoPole, SmootherShape::Bessel] {
            let mut f = TorqueSmoother::default();
            let mut y = 0.0;
            let n = (0.5 * hz) as usize;
            for k in 0..n {
                y = f.step(k as f32 / hz, tau, 1.0 / hz, shape);
            }
            let lag = n as f32 / hz - y;
            assert!((lag - tau).abs() < 5e-4, "{shape:?}: ramp lag {lag} s vs tau {tau}");
        }
        let ripple = |shape: SmootherShape| {
            let mut f = TorqueSmoother::default();
            let mut amp = 0.0f32;
            for k in 0..(hz as usize) {
                let u = (2.0 * std::f32::consts::PI * 60.0 * k as f32 / hz).sin();
                let y = f.step(u, tau, 1.0 / hz, shape);
                if k > hz as usize / 2 {
                    amp = amp.max(y.abs());
                }
            }
            amp
        };
        let (two, bessel) = (ripple(SmootherShape::TwoPole), ripple(SmootherShape::Bessel));
        assert!(bessel < two * 0.9, "60 Hz ripple: bessel {bessel} vs two-pole {two}");
    }
    /// Switching shape mid-signal hands the output across without a step.
    #[test]
    fn switching_shape_never_steps_the_output() {
        let mut f = TorqueSmoother::default();
        let mut prev = 0.0f32;
        for k in 0..400 {
            let shape = if (k / 50) % 2 == 0 { SmootherShape::TwoPole } else { SmootherShape::Bessel };
            let y = f.step(0.8, 0.012, 1.0 / 200.0, shape);
            assert!((y - prev).abs() < 0.4, "tick {k}: {prev} -> {y}");
            prev = y;
        }
        assert!((prev - 0.8).abs() < 1e-3);
    }
}
