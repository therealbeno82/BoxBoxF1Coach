//! The FFB output trace and tyre log behind the FFB tab's Export trace button
//! (`scripts/analyze-ffb-trace.mjs` reads the file).

use serde::Serialize;

use super::settings::FfbSettings;
use super::slide_angle::TyreMemory;
use crate::telemetry::state::FfbTelemetry;

/// Ring capacity: ~45 s of output at 360 Hz, ~80 s at 200 Hz.
const TRACE_CAP: usize = 16_384;
/// Tyre log capacity: ~4.5 minutes of game frames at 60 Hz — two or three laps,
/// enough to see the tyre curve over a whole lap rather than a few corners.
const TYRE_CAP: usize = 16_384;

/// One game frame of the front tyres, FL FR — so the game's tyre curve can be
/// measured offline (`scripts/analyze-ffb-trace.mjs` prints it) and what the
/// Auto collapse angle learned from it checked against the curve itself.
#[derive(Clone, Copy, Default, Serialize)]
pub struct TyreSample {
    /// Seconds, on the same origin as the output samples.
    pub t: f32,
    pub speed: f32,
    /// |slip angle| (deg).
    pub alpha: [f32; 2],
    pub fy: [f32; 2],
    pub fz: [f32; 2],
    pub fx: [f32; 2],
    pub slip: [f32; 2],
    pub surface: [u8; 2],
    /// Which tyres the learner took this frame (bit 0 FL, bit 1 FR).
    pub used: u8,
    /// The learner after this frame: slide angle (deg, 0 = none yet), how far
    /// it believes it, and the grip the fit implies.
    pub learned: f32,
    pub conf: f32,
    pub grip: f32,
    /// The angle Per Tyre would give each tyre at this frame's load (deg) —
    /// so a trace shows how the angle tracks load, whatever mode was driven.
    pub angle: [f32; 2],
    /// The kind of tyre fitted (`TYRE_*`) and grip compensation's multiplier at
    /// full strength after this frame — recorded whatever the setting, so a
    /// trace shows what compensation would have done.
    pub tyre: u8,
    pub comp: f32,
    /// The game's own session clock for this frame (s) — against `t`, which is
    /// when it ARRIVED, it shows the network's jitter.
    pub st: Option<f32>,
    /// The car's g (lateral, longitudinal).
    pub g: [f32; 2],
    /// Brake pedal, whether ABS is on, and the front tyres' damage (%, FL FR):
    /// what the ABS and tyre-damage effects read.
    pub brake: f32,
    pub abs: bool,
    pub dmg: [u8; 2],
}

/// One tick of the output the wheel actually received, for offline spectral
/// analysis (`scripts/analyze-ffb-trace.mjs`). Deliberately small and `Copy`.
#[derive(Clone, Copy, Default, Serialize)]
pub struct TraceSample {
    /// Seconds since the first recorded sample.
    pub t: f32,
    pub lat: f32,
    pub steer: f32,
    pub torque: f32,
    /// The two parts of `torque`: the smoothed base force and the software
    /// vibration added after the smoother. Recorded apart so a trace can say
    /// which one put energy in a band — the software rumble is MEANT to sit
    /// above 25 Hz, where grain from the base would be a fault.
    pub base: f32,
    pub fx: f32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceDump {
    pub hz: f32,
    /// Oldest first, so a consumer can treat it as a plain time series.
    pub samples: Vec<TraceSample>,
    /// The front tyres, one entry per game frame, oldest first. Recorded with or
    /// without a wheel open — measuring the tyre curve needs no wheel.
    pub tyre: Vec<TyreSample>,
    /// The FFB settings the newest samples were driven with, and when (trace
    /// seconds) they last changed while recording — so a dry-vs-wet comparison
    /// can't be thrown by a Full-Scale Force changed between the two, and a
    /// trace says for itself which tyre model and collapse mode it was driven
    /// on. Before this, a driver's Invert Force had to be worked out from the
    /// signs in the data.
    pub settings: Option<FfbSettings>,
    pub settings_changed_t: Option<f32>,
}

/// Bounded history of the FFB output. The real-time thread only ever
/// `try_lock`s it, so a reader copying a trace can never stall a tick.
pub struct FfbTrace {
    samples: Vec<TraceSample>,
    head: usize,
    tyre: Vec<TyreSample>,
    tyre_head: usize,
    origin_s: f64,
    settings: Option<FfbSettings>,
    settings_changed_s: Option<f64>,
}

impl Default for FfbTrace {
    /// Allocate the whole ring UP FRONT, once, off the real-time thread.
    ///
    /// `Vec::new()` meant the first TRACE_CAP samples grew by doubling — ~15
    /// reallocations, the last a 256 KiB malloc + memcpy — on the thread running
    /// at THREAD_PRIORITY_TIME_CRITICAL, inside a 2.8 ms tick, while holding the
    /// trace mutex. That covered the first 45-80 s after a wheel opened, which is
    /// exactly when someone would be capturing an A/B trace.
    fn default() -> Self {
        Self {
            samples: Vec::with_capacity(TRACE_CAP),
            head: 0,
            tyre: Vec::with_capacity(TYRE_CAP),
            tyre_head: 0,
            origin_s: 0.0,
            settings: None,
            settings_changed_s: None,
        }
    }
}

impl FfbTrace {
    /// Keep the settings the samples are being recorded under, and stamp the
    /// moment they change. Test Force / Test Rumble are bench buttons, not
    /// tuning, so pressing them is not a change.
    pub fn note_settings(&mut self, now_s: f64, c: &FfbSettings) {
        let c = FfbSettings { test_force: 0.0, test_rumble: 0.0, ..*c };
        match self.settings {
            Some(prev) if prev == c => {}
            Some(_) => {
                self.settings = Some(c);
                self.settings_changed_s = Some(now_s);
            }
            None => self.settings = Some(c),
        }
    }

    pub fn record(&mut self, now_s: f64, telem: &FfbTelemetry, torque: f32, base: f32, fx: f32) {
        if self.origin_s <= 0.0 {
            self.origin_s = now_s;
        }
        let s = TraceSample {
            t: (now_s - self.origin_s) as f32,
            lat: telem.front_lat_force,
            steer: telem.steer,
            torque,
            base,
            fx,
        };
        if self.samples.len() < TRACE_CAP {
            self.samples.push(s);
        } else {
            self.samples[self.head] = s;
            self.head = (self.head + 1) % TRACE_CAP;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_tyre(
        &mut self,
        now_s: f64,
        session_time: Option<f32>,
        f: &FfbTelemetry,
        used: u8,
        l: &TyreMemory,
        manual_deg: f32,
        comp: f32,
    ) {
        if self.origin_s <= 0.0 {
            self.origin_s = now_s;
        }
        let s = TyreSample {
            t: (now_s - self.origin_s) as f32,
            speed: f.speed_kmh,
            alpha: f.front_slip_angles.map(|a| a.to_degrees()),
            fy: f.front_lat_forces,
            fz: f.front_vert_forces,
            fx: f.front_lon_forces,
            slip: [f.slip_ratios[2], f.slip_ratios[3]],
            surface: [f.disc.surface[2], f.disc.surface[3]],
            used,
            learned: l.learned_deg().unwrap_or(0.0),
            conf: l.confidence(),
            grip: l.grip(),
            angle: f.front_vert_forces.map(|fz| l.collapse_deg_at(manual_deg, fz)),
            tyre: l.tyre(),
            comp,
            st: session_time,
            g: [f.lateral_g, f.longitudinal_g],
            brake: f.brake,
            abs: f.disc.abs,
            dmg: f.disc.tyre_damage,
        };
        if self.tyre.len() < TYRE_CAP {
            self.tyre.push(s);
        } else {
            self.tyre[self.tyre_head] = s;
            self.tyre_head = (self.tyre_head + 1) % TYRE_CAP;
        }
    }

    /// Output samples and tyre frames held.
    pub fn counts(&self) -> (usize, usize) {
        (self.samples.len(), self.tyre.len())
    }

    /// `fallback_hz` is only used when the trace is too short to measure.
    ///
    /// The rate is DERIVED from the samples' own timestamps rather than taken
    /// from the setting, because the setting can have changed since they were
    /// recorded — and A/B-ing one output rate against another is the whole
    /// reason this export exists, so trusting the live value mislabelled exactly
    /// the comparison being made and shifted every band in the PSD that
    /// `scripts/analyze-ffb-trace.mjs` prints. It is the MEDIAN step, not span ÷
    /// count: nothing is recorded while the wheel is released, so the ring can
    /// hold several stretches of driving with gaps between them, and a gap would
    /// otherwise read as a slower rate.
    pub fn snapshot(&self, fallback_hz: f32) -> TraceDump {
        let mut samples = Vec::with_capacity(self.samples.len());
        if self.samples.len() < TRACE_CAP {
            samples.extend_from_slice(&self.samples);
        } else {
            samples.extend_from_slice(&self.samples[self.head..]);
            samples.extend_from_slice(&self.samples[..self.head]);
        }
        let mut steps: Vec<f32> = samples.windows(2).map(|p| p[1].t - p[0].t).filter(|d| *d > 1e-6).collect();
        let hz = if steps.len() >= 8 {
            steps.sort_by(f32::total_cmp);
            1.0 / steps[steps.len() / 2]
        } else {
            fallback_hz
        };
        let mut tyre = Vec::with_capacity(self.tyre.len());
        if self.tyre.len() < TYRE_CAP {
            tyre.extend_from_slice(&self.tyre);
        } else {
            tyre.extend_from_slice(&self.tyre[self.tyre_head..]);
            tyre.extend_from_slice(&self.tyre[..self.tyre_head]);
        }
        TraceDump {
            hz,
            samples,
            tyre,
            settings: self.settings,
            settings_changed_t: self.settings_changed_s.map(|s| (s - self.origin_s) as f32),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::ffb::settings::FfbSettings;
    use crate::telemetry::state::FfbTelemetry;

    #[test]
    fn a_trace_with_a_pause_in_it_still_reports_its_real_rate() {
        // Two stretches of driving at 300 Hz with a 20 s pause between them,
        // which is not recorded: span ÷ count would call that ~150 Hz.
        let mut tr = super::FfbTrace::default();
        let s = FfbTelemetry::default();
        for k in 0..3000 {
            let t = 100.0 + k as f64 / 300.0 + if k >= 1500 { 20.0 } else { 0.0 };
            tr.record(t, &s, 0.1, 0.1, 0.0);
        }
        let hz = tr.snapshot(60.0).hz;
        assert!((hz - 300.0).abs() < 1.0, "{hz} Hz");
        // Too short to measure: the setting stands.
        assert_eq!(super::FfbTrace::default().snapshot(60.0).hz, 60.0);
    }

    #[test]
    fn a_trace_says_what_settings_it_was_driven_with_and_when_they_changed() {
        let mut tr = super::FfbTrace::default();
        let s = FfbTelemetry::default();
        let a = FfbSettings { max_force_n: 9500.0, invert_force: true, ..FfbSettings::default() };
        for k in 0..100 {
            let t = 50.0 + k as f64 * 0.01;
            tr.record(t, &s, 0.1, 0.1, 0.0);
            tr.note_settings(t, &a);
        }
        // Pressing Test Force is not a change of tuning.
        tr.note_settings(51.0, &FfbSettings { test_force: 0.3, ..a });
        let d = tr.snapshot(60.0);
        assert_eq!(d.settings.map(|c| (c.max_force_n, c.invert_force)), Some((9500.0, true)));
        assert_eq!(d.settings_changed_t, None);
        // A real change is stamped on the trace's own clock.
        tr.note_settings(51.5, &FfbSettings { max_force_n: 8000.0, ..a });
        let d = tr.snapshot(60.0);
        assert_eq!(d.settings.map(|c| c.max_force_n), Some(8000.0));
        assert!((d.settings_changed_t.unwrap() - 1.5).abs() < 1e-4);
        // And it reaches the file under the names the analyzer reads.
        let json = serde_json::to_string(&d).unwrap();
        assert!(json.contains(r#""settingsChangedT":1.5"#) && json.contains(r#""maxForceN":8000"#), "{}", &json[json.len() - 300..]);
    }
}
