//! FFB tunables + output signals. Ported from the C++ `FFBSettings`/`FFBSignals`
//! (`types.h:102-142`). serde camelCase keys match the original app's field names
//! so the React tab and its saved profiles speak the same vocabulary.

use serde::{Deserialize, Serialize};

// FFB output-rate bounds (C++ `FFB_MIN_HZ` / `FFB_MAX_HZ`). The engine's output
// loop free-runs at `ffb_update_hz`, independent of the game's ~60 Hz telemetry.
pub const FFB_MIN_HZ: i32 = 30;
pub const FFB_MAX_HZ: i32 = 360;

// Re-arm delay after a freeze before force returns.
pub const FFB_REARM_MS: i64 = 150;

/// What the base torque makes of the front tyres' forces.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub enum TyreModel {
    /// Torque follows the summed front lateral force, with the hand-tuned
    /// understeer drop and peak hump on top — the engine's original model.
    #[default]
    Classic,
    /// Each front tyre's lateral force times a trail that collapses as its slip
    /// angle grows (brush-model shape): the mechanism that makes a real wheel go
    /// light BEFORE the front lets go, rather than at a threshold.
    Aligning,
}

/// Where the aligning model's collapse angle comes from.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub enum CollapseMode {
    /// The Trail Collapse Angle setting, as it is.
    #[default]
    Fixed,
    /// Learned from the game's own front-tyre curve (`slide_angle.rs`), so it
    /// follows the conditions (measured: ~7° dry, ~11° wet). The setting is the
    /// angle used until there is enough cornering to learn from, and whenever
    /// the learner isn't sure.
    Auto,
    /// Auto, with each front tyre's angle taken from the load it carries now
    /// (`SlideAngleLearner::collapse_deg_at`): the loaded outside tyre lets go
    /// later than the light inside one. Where a load hasn't been learned yet
    /// it is Auto's single angle.
    PerTyre,
}

/// The shape of the torque smoother. Both have the same low-frequency lag
/// (`smoothing` × 80 ms); they differ in what they do above it.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub enum SmootherShape {
    /// Two identical cascaded poles: critically damped, never overshoots. The
    /// original.
    #[default]
    TwoPole,
    /// Second-order Bessel: the same lag, ~20% more attenuation of the game's
    /// 60 Hz frame grain and its harmonics, for a 0.4% step overshoot. Replayed
    /// over two real logs it is 2-5% smoother at the same Smoothing, or as
    /// smooth with ~0.6 ms less total lag — small; an A/B for feel.
    Bessel,
}

/// What sets the front-scrub vibration off.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub enum ScrubTrigger {
    /// The original: both fronts' average slip past 65% of a fixed 8° (5.2°),
    /// gated by cornering g. About the grip peak in the dry; on inters, whose
    /// tyre peaks at ~8-10°, it fires at ~80% grip.
    #[default]
    Fixed,
    /// Past the tyres' own peak-grip angle, learned from the game's tyre curve
    /// and weighted by load (`effects::front_limit`) — so only beyond the real
    /// limit, dry or wet.
    Limit,
}

/// Where the lockup / wheelspin / scrub vibration is rendered.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub enum RumbleRenderer {
    /// The base's own DirectInput sine — the original path. One pitch at a time,
    /// latched when a rumble starts.
    #[default]
    Device,
    /// Synthesised here and added to the constant force after smoothing: every
    /// cue keeps its own pitch and the severity glide actually plays. Pitch is
    /// limited to 0.4× the update rate.
    Software,
}

#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FfbSettings {
    pub overall_strength: f32,
    pub grip_loss_strength: f32,
    pub understeer_strength: f32,
    pub oversteer_strength: f32,
    pub peak_emphasis: f32,
    pub smoothing: f32,
    pub smoother_shape: SmootherShape,
    pub min_speed_kmh: f32,
    pub ffb_update_hz: i32,
    pub max_force_n: f32,
    pub invert_force: bool,
    pub lockup_strength: f32,
    pub lockup_hz: f32,
    pub wheelspin_strength: f32,
    pub wheelspin_hz: f32,
    pub scrub_strength: f32,
    pub scrub_hz: f32,
    pub braking_strength: f32,
    pub braking_invert: bool,
    pub max_output: f32,
    pub soft_start_sec: f32,
    pub tt_start_hold_sec: f32,
    pub run_up_release_m: f32,
    pub min_force: f32,
    /// Judder from a locked REAR wheel (a downshift or lift with too much engine
    /// braking). 0 = off.
    pub rear_lockup_strength: f32,
    /// Its pitch, set apart from the front's (`lockup_hz`). It used to be fixed at
    /// 0.8× the front pitch, so the default is exactly that of the default front
    /// pitch (28 × 0.8), and the page fills it in as 0.8× the front for a saved
    /// setting from before it existed — nobody's rear pitch moves until they move it.
    pub rear_lockup_hz: f32,
    pub tyre_model: TyreModel,
    /// Aligning model: the slip angle (degrees) at which a tyre's own trail has
    /// collapsed to nothing — the full-slide angle.
    pub trail_collapse_deg: f32,
    /// Aligning model: take the collapse angle as set, or learn it.
    pub trail_collapse_mode: CollapseMode,
    /// Aligning model: the share of steering weight left when the fronts are
    /// fully sliding (the mechanical trail's share of the total).
    pub full_slide_weight: f32,
    /// Countersteer nudge as the rear starts to slide, from how fast the sideslip
    /// is growing. 0 = off.
    pub slide_kick: f32,
    pub rumble_renderer: RumbleRenderer,
    /// Soft clipping: the top `soft_clip` of the range is compressed with a tanh
    /// instead of flattened at ±1. 0 = off (the original hard clamp).
    pub soft_clip: f32,
    /// Give back the wheel weight low grip takes away: the tyre force is scaled
    /// by DRY_GRIP ÷ the learned grip of the tyre fitted, blended in by this
    /// (0 = off, 1 = the whole grip part). Measured, that is about two thirds of
    /// the wet's lightness; the rest is slower corners and is left alone, so the
    /// wheel still goes a little lighter in low grip.
    pub grip_compensation: f32,
    /// The Limit Cue: each front tyre's force eases down by `limit_cue_depth`
    /// once its slip passes `limit_cue_onset` × the angle at which its learned
    /// curve reaches peak grip (`effects::limit_drop`). Either tyre model. Off by
    /// default, so a saved profile feels as it did.
    pub limit_cue_on: bool,
    pub limit_cue_depth: f32,
    pub limit_cue_onset: f32,
    pub scrub_trigger: ScrubTrigger,

    // ── Effect toggles ──
    // Every effect below has an on/off switch beside its strength, so the FFB
    // tab can add and remove effects in one click without losing the tuning.
    // The four tyre-rumble cues default ON (they always were); every effect
    // added with the toggles defaults OFF, so an old profile feels unchanged.
    pub lockup_on: bool,
    pub rear_lockup_on: bool,
    pub wheelspin_on: bool,
    pub scrub_on: bool,
    /// Road & kerbs — a rumble on kerbs that rises in pitch with speed.
    pub kerb_on: bool,
    pub kerb_strength: f32,
    /// Road & kerbs — texture off the track (grass, gravel, sand …).
    pub surface_on: bool,
    pub surface_strength: f32,
    /// Events — a short pulse on each gear change.
    pub shift_on: bool,
    pub shift_strength: f32,
    /// Steering column — weight at low speed, rendered by the base's friction
    /// effect (tyre scrub resists the wheel hardest when the car is barely
    /// moving).
    pub low_speed_on: bool,
    pub low_speed_strength: f32,
    /// Steering column — the base's damper follows road speed and eases off
    /// as the fronts slide, replacing the original damper curve (which rose
    /// with slip).
    pub speed_damping_on: bool,
    pub speed_damping_strength: f32,
    /// Steering column — Braking Weight rendered by the base's damper instead
    /// of computed here from the 60 Hz steering data: no lag and no direction to
    /// get wrong. Needs a base that accepts the damper.
    pub brake_damper_on: bool,
    /// Events — a pulse while ABS is holding the fronts at the limit (only with
    /// the game's ABS assist on).
    pub abs_on: bool,
    pub abs_strength: f32,
    /// Events — a once-per-revolution thump from a damaged front tyre.
    pub tyre_damage_on: bool,
    pub tyre_damage_strength: f32,
    /// Coaching — a tick at each braking point of the loaded reference lap (the
    /// same braking points the spoken calls use, so only with a reference that
    /// matches the lap being driven).
    pub brake_tick_on: bool,
    pub brake_tick_strength: f32,
    // Only the output loop may set these, while a momentary test is held.
    #[serde(skip)]
    pub test_force: f32,
    #[serde(skip)]
    pub test_rumble: f32,
}

impl Default for FfbSettings {
    fn default() -> Self {
        FfbSettings {
            overall_strength: 0.85,
            grip_loss_strength: 0.70,
            understeer_strength: 0.80,
            oversteer_strength: 0.90,
            peak_emphasis: 0.00,
            smoothing: 0.15,
            smoother_shape: SmootherShape::TwoPole,
            min_speed_kmh: 10.0,
            ffb_update_hz: 200,
            max_force_n: 12000.0,
            invert_force: false,
            lockup_strength: 0.60,
            lockup_hz: 28.0,
            wheelspin_strength: 0.40,
            wheelspin_hz: 10.0,
            scrub_strength: 0.50,
            scrub_hz: 45.0,
            braking_strength: 0.50,
            braking_invert: false,
            max_output: 1.00,
            soft_start_sec: 0.50,
            tt_start_hold_sec: 6.00,
            run_up_release_m: 500.0,
            min_force: 0.00,
            rear_lockup_strength: 0.40,
            rear_lockup_hz: 22.4,
            tyre_model: TyreModel::Classic,
            trail_collapse_deg: 10.0,
            trail_collapse_mode: CollapseMode::Fixed,
            full_slide_weight: 0.50,
            slide_kick: 0.00,
            rumble_renderer: RumbleRenderer::Device,
            soft_clip: 0.00,
            grip_compensation: 0.00,
            limit_cue_on: false,
            limit_cue_depth: 0.25,
            limit_cue_onset: 0.90,
            scrub_trigger: ScrubTrigger::Fixed,
            lockup_on: true,
            rear_lockup_on: true,
            wheelspin_on: true,
            scrub_on: true,
            kerb_on: false,
            kerb_strength: 0.50,
            surface_on: false,
            surface_strength: 0.50,
            shift_on: false,
            shift_strength: 0.40,
            low_speed_on: false,
            low_speed_strength: 0.40,
            speed_damping_on: false,
            speed_damping_strength: 0.50,
            brake_damper_on: false,
            abs_on: false,
            abs_strength: 0.50,
            tyre_damage_on: false,
            tyre_damage_strength: 0.50,
            brake_tick_on: false,
            brake_tick_strength: 0.50,
            test_force: 0.0,
            test_rumble: 0.0,
        }
    }
}

impl FfbSettings {
    /// Every field forced into the range the FFB tab's sliders offer, and any
    /// non-finite number replaced by its default.
    ///
    /// `set_ffb_settings` used to store whatever arrived. The sliders can't go out
    /// of range, but an imported profile (a hand-editable JSON file) or a stale
    /// saved one can — and some out-of-range values are not merely odd but
    /// dangerous: a NaN latches every filter, and a negative `max_output` defeats
    /// the safety cap. The bounds mirror FfbScreen's
    /// ROWS (and are a little wider nowhere).
    pub fn sanitized(self) -> FfbSettings {
        let d = FfbSettings::default();
        let f = |v: f32, lo: f32, hi: f32, def: f32| if v.is_finite() { v.clamp(lo, hi) } else { def };
        FfbSettings {
            overall_strength: f(self.overall_strength, 0.0, 1.0, d.overall_strength),
            grip_loss_strength: f(self.grip_loss_strength, 0.0, 2.0, d.grip_loss_strength),
            understeer_strength: f(self.understeer_strength, 0.0, 2.0, d.understeer_strength),
            oversteer_strength: f(self.oversteer_strength, 0.0, 1.0, d.oversteer_strength),
            peak_emphasis: f(self.peak_emphasis, 0.0, 1.0, d.peak_emphasis),
            smoothing: f(self.smoothing, 0.0, 0.5, d.smoothing),
            smoother_shape: self.smoother_shape,
            min_speed_kmh: f(self.min_speed_kmh, 0.0, 100.0, d.min_speed_kmh),
            ffb_update_hz: self.ffb_update_hz.clamp(FFB_MIN_HZ, FFB_MAX_HZ),
            max_force_n: f(self.max_force_n, 1000.0, 30000.0, d.max_force_n),
            invert_force: self.invert_force,
            lockup_strength: f(self.lockup_strength, 0.0, 1.0, d.lockup_strength),
            lockup_hz: f(self.lockup_hz, 5.0, 80.0, d.lockup_hz),
            wheelspin_strength: f(self.wheelspin_strength, 0.0, 1.0, d.wheelspin_strength),
            wheelspin_hz: f(self.wheelspin_hz, 5.0, 80.0, d.wheelspin_hz),
            scrub_strength: f(self.scrub_strength, 0.0, 1.0, d.scrub_strength),
            scrub_hz: f(self.scrub_hz, 5.0, 80.0, d.scrub_hz),
            braking_strength: f(self.braking_strength, 0.0, 1.0, d.braking_strength),
            braking_invert: self.braking_invert,
            max_output: f(self.max_output, 0.0, 1.0, d.max_output),
            soft_start_sec: f(self.soft_start_sec, 0.0, 2.0, d.soft_start_sec),
            tt_start_hold_sec: f(self.tt_start_hold_sec, 0.0, 10.0, d.tt_start_hold_sec),
            run_up_release_m: f(self.run_up_release_m, 0.0, 2000.0, d.run_up_release_m),
            min_force: f(self.min_force, 0.0, 0.3, d.min_force),
            rear_lockup_strength: f(self.rear_lockup_strength, 0.0, 1.0, d.rear_lockup_strength),
            rear_lockup_hz: f(self.rear_lockup_hz, 5.0, 80.0, d.rear_lockup_hz),
            tyre_model: self.tyre_model,
            // A collapse angle near zero would make every degree of slip a full
            // slide; the floor keeps the trail curve a curve.
            trail_collapse_deg: f(self.trail_collapse_deg, 4.0, 20.0, d.trail_collapse_deg),
            trail_collapse_mode: self.trail_collapse_mode,
            full_slide_weight: f(self.full_slide_weight, 0.2, 0.9, d.full_slide_weight),
            slide_kick: f(self.slide_kick, 0.0, 1.0, d.slide_kick),
            rumble_renderer: self.rumble_renderer,
            soft_clip: f(self.soft_clip, 0.0, 0.5, d.soft_clip),
            grip_compensation: f(self.grip_compensation, 0.0, 1.0, d.grip_compensation),
            limit_cue_on: self.limit_cue_on,
            limit_cue_depth: f(self.limit_cue_depth, 0.0, 0.6, d.limit_cue_depth),
            limit_cue_onset: f(self.limit_cue_onset, 0.6, 1.2, d.limit_cue_onset),
            scrub_trigger: self.scrub_trigger,
            lockup_on: self.lockup_on,
            rear_lockup_on: self.rear_lockup_on,
            wheelspin_on: self.wheelspin_on,
            scrub_on: self.scrub_on,
            kerb_on: self.kerb_on,
            kerb_strength: f(self.kerb_strength, 0.0, 1.0, d.kerb_strength),
            surface_on: self.surface_on,
            surface_strength: f(self.surface_strength, 0.0, 1.0, d.surface_strength),
            shift_on: self.shift_on,
            shift_strength: f(self.shift_strength, 0.0, 1.0, d.shift_strength),
            low_speed_on: self.low_speed_on,
            low_speed_strength: f(self.low_speed_strength, 0.0, 1.0, d.low_speed_strength),
            speed_damping_on: self.speed_damping_on,
            speed_damping_strength: f(self.speed_damping_strength, 0.0, 1.0, d.speed_damping_strength),
            brake_damper_on: self.brake_damper_on,
            abs_on: self.abs_on,
            abs_strength: f(self.abs_strength, 0.0, 1.0, d.abs_strength),
            tyre_damage_on: self.tyre_damage_on,
            tyre_damage_strength: f(self.tyre_damage_strength, 0.0, 1.0, d.tyre_damage_strength),
            brake_tick_on: self.brake_tick_on,
            brake_tick_strength: f(self.brake_tick_strength, 0.0, 1.0, d.brake_tick_strength),
            test_force: f(self.test_force, -1.0, 1.0, 0.0),
            test_rumble: f(self.test_rumble, 0.0, 1.0, 0.0),
        }
    }
}

/// FFB output signals (C++ `FFBSignals`).
#[derive(Clone, Copy)]
pub struct FfbSignals {
    pub torque: f32,   // -1..1 main wheel force
    pub friction: f32, //  0..1 damping
    pub rumble: f32,   //  0..1 vibration magnitude (the DEVICE sine; 0 in software mode)
    pub rumble_hz: f32,
    /// 0..1 ceiling on the force the base's damper may produce. The damper is
    /// computed by the base from its own wheel speed, so capping its coefficient
    /// does not cap its force — this does, and it is the Max Output cap. It caps
    /// the base's friction effect the same way.
    pub damper_sat: f32,
    /// 0..1 coefficient for the base's FRICTION effect (Coulomb friction: a
    /// resistance to turning the wheel that does not depend on how fast it
    /// turns) — the steering column's low-speed weight. Distinct from `friction`
    /// above, which despite its name drives the DAMPER.
    pub coulomb: f32,
}

impl Default for FfbSignals {
    fn default() -> Self {
        FfbSignals {
            torque: 0.0,
            friction: 0.0,
            rumble: 0.0,
            rumble_hz: 20.0,
            damper_sat: 0.0,
            coulomb: 0.0,
        }
    }
}

/// Thin alias for `f32::clamp` — kept as a free function so the ~50 engine call
/// sites read `clampf(expr, lo, hi)` instead of wrapping every expression in
/// parens for a method call. Same NaN semantics as std (NaN passes through).
#[inline]
pub fn clampf(v: f32, lo: f32, hi: f32) -> f32 {
    v.clamp(lo, hi)
}

#[inline]
pub fn signf(v: f32) -> f32 {
    if v >= 0.0 {
        1.0
    } else {
        -1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A profile saved before these settings existed carries none of their keys.
    /// It must load as exactly the feel it was saved with: Classic, the device
    /// sine, no kick, no soft clip.
    #[test]
    fn an_old_profile_loads_as_the_feel_it_was_saved_with() {
        let old: FfbSettings = serde_json::from_str(r#"{"overallStrength":0.7,"lockupHz":30}"#).unwrap();
        assert_eq!(old.overall_strength, 0.7);
        assert_eq!(old.tyre_model, TyreModel::Classic);
        assert_eq!(old.rumble_renderer, RumbleRenderer::Device);
        assert_eq!((old.slide_kick, old.soft_clip, old.grip_compensation), (0.0, 0.0, 0.0));
        let d = FfbSettings::default();
        assert_eq!((old.trail_collapse_deg, old.full_slide_weight), (d.trail_collapse_deg, d.full_slide_weight));
        assert_eq!(old.trail_collapse_mode, CollapseMode::Fixed);
        // The rumble cues it always had stay on; every effect it never had stays off.
        assert!(old.lockup_on && old.rear_lockup_on && old.wheelspin_on && old.scrub_on);
        assert!(![
            old.kerb_on, old.surface_on, old.shift_on,
            old.low_speed_on, old.speed_damping_on, old.brake_damper_on,
            old.abs_on, old.tyre_damage_on, old.brake_tick_on,
        ]
        .contains(&true));
        assert_eq!(old.smoother_shape, SmootherShape::TwoPole);
        assert!(!old.limit_cue_on);
        assert_eq!(old.scrub_trigger, ScrubTrigger::Fixed);
    }

    #[test]
    fn the_limit_cue_settings_speak_the_ui_vocabulary_and_are_bounded() {
        let s: FfbSettings = serde_json::from_str(
            r#"{"limitCueOn":true,"limitCueDepth":0.4,"limitCueOnset":1.0,"scrubTrigger":"limit"}"#,
        )
        .unwrap();
        assert!(s.limit_cue_on);
        assert_eq!((s.limit_cue_depth, s.limit_cue_onset), (0.4, 1.0));
        assert_eq!(s.scrub_trigger, ScrubTrigger::Limit);
        let json = serde_json::to_string(&FfbSettings::default()).unwrap();
        for key in [r#""limitCueOn":false"#, r#""limitCueDepth":"#, r#""limitCueOnset":"#, r#""scrubTrigger":"fixed""#] {
            assert!(json.contains(key), "{key} missing from {json}");
        }
        let wild = FfbSettings { limit_cue_depth: 2.0, limit_cue_onset: f32::NAN, ..s }.sanitized();
        assert_eq!(wild.limit_cue_depth, 0.6);
        assert_eq!(wild.limit_cue_onset, FfbSettings::default().limit_cue_onset);
        assert_eq!(FfbSettings { limit_cue_onset: 0.1, ..s }.sanitized().limit_cue_onset, 0.6);
    }

    /// The review's additions, as the FFB tab sends them, and their bounds.
    #[test]
    fn the_review_settings_speak_the_ui_vocabulary_and_are_bounded() {
        let s: FfbSettings = serde_json::from_str(
            r#"{"smootherShape":"bessel","absOn":true,"absStrength":0.4,"tyreDamageOn":true,
                "tyreDamageStrength":0.6,"brakeTickOn":true,"brakeTickStrength":0.7}"#,
        )
        .unwrap();
        assert_eq!(s.smoother_shape, SmootherShape::Bessel);
        assert!(s.abs_on && s.tyre_damage_on && s.brake_tick_on);
        assert_eq!((s.abs_strength, s.tyre_damage_strength, s.brake_tick_strength), (0.4, 0.6, 0.7));
        let json = serde_json::to_string(&FfbSettings::default()).unwrap();
        assert!(json.contains(r#""smootherShape":"twoPole""#), "{json}");
        let wild = FfbSettings {
            abs_strength: f32::NAN,
            tyre_damage_strength: -1.0,
            brake_tick_strength: 9.0,
            ..s
        }
        .sanitized();
        assert_eq!(wild.abs_strength, FfbSettings::default().abs_strength);
        assert_eq!((wild.tyre_damage_strength, wild.brake_tick_strength), (0.0, 1.0));
        assert_eq!(wild.smoother_shape, SmootherShape::Bessel);
    }

    /// Load Sensitivity, Load Reference, Slew Limit, Crash Protection, Wheel Tug,
    /// Frame Interpolation, Reconstruction Delay and the Bumps, Engine, Bottoming
    /// and Impacts effects were removed, but profiles
    /// saved with them are still on disk. Their keys must be ignored, not make `set_ffb_settings` reject the
    /// whole object.
    #[test]
    fn a_profile_with_removed_settings_still_loads() {
        let s: FfbSettings = serde_json::from_str(
            r#"{"overallStrength":0.6,"loadSensitivity":0.5,"loadRefN":9000,
                "bumpsOn":true,"bumpsStrength":0.8,"engineOn":true,"engineStrength":0.4,
                "bottomingOn":true,"bottomingStrength":0.5,"slewLimit":5.0,
                "impactOn":true,"impactStrength":0.6,"crashProtectOn":true,
                "crashProtectFloor":0.25,"crashProtectSec":1.5,"tugOn":true,"tugStrength":0.3,
                "interpolation":"linear","interpDelayFrac":1.0,"damping":0.0,"kerbOn":true}"#,
        )
        .unwrap();
        assert_eq!(s.overall_strength, 0.6);
        assert!(s.kerb_on);
    }

    /// The effect toggles go back and forth from the FFB tab as camelCase booleans.
    #[test]
    fn the_effect_toggles_speak_the_ui_vocabulary() {
        let s: FfbSettings = serde_json::from_str(
            r#"{"kerbOn":true,"kerbStrength":0.7,"surfaceOn":true,
                "shiftOn":true,
                "lowSpeedOn":true,"speedDampingOn":true,"brakeDamperOn":true,"lockupOn":false}"#,
        )
        .unwrap();
        assert!(s.kerb_on && s.surface_on && s.shift_on);
        assert!(s.low_speed_on && s.speed_damping_on && s.brake_damper_on);
        assert!(!s.lockup_on);
        assert_eq!(s.kerb_strength, 0.7);
        let wild = FfbSettings { kerb_strength: 4.0, shift_strength: f32::NAN, ..s }.sanitized();
        assert_eq!(wild.kerb_strength, 1.0);
        assert_eq!(wild.shift_strength, FfbSettings::default().shift_strength);
    }

    /// The FFB tab sends camelCase keys and lower-case enum values; a mismatch
    /// would make `set_ffb_settings` reject the whole object and leave the
    /// engine on its old settings without a word.
    #[test]
    fn the_new_settings_speak_the_ui_vocabulary() {
        let s: FfbSettings = serde_json::from_str(
            r#"{"tyreModel":"aligning","rumbleRenderer":"software","trailCollapseDeg":12,
                "trailCollapseMode":"auto","fullSlideWeight":0.4,"slideKick":0.5,"softClip":0.2,"rearLockupStrength":0.3}"#,
        )
        .unwrap();
        assert_eq!(s.tyre_model, TyreModel::Aligning);
        assert_eq!(s.rumble_renderer, RumbleRenderer::Software);
        assert_eq!(s.trail_collapse_mode, CollapseMode::Auto);
        let p: FfbSettings = serde_json::from_str(r#"{"trailCollapseMode":"perTyre"}"#).unwrap();
        assert_eq!(p.trail_collapse_mode, CollapseMode::PerTyre);
        assert_eq!(p.sanitized().trail_collapse_mode, CollapseMode::PerTyre);
        assert_eq!(
            (s.trail_collapse_deg, s.full_slide_weight, s.slide_kick, s.soft_clip, s.rear_lockup_strength),
            (12.0, 0.4, 0.5, 0.2, 0.3)
        );
        let json = serde_json::to_string(&FfbSettings::default()).unwrap();
        for key in [
            r#""tyreModel":"classic""#,
            r#""rumbleRenderer":"device""#,
            r#""trailCollapseMode":"fixed""#,
            r#""trailCollapseDeg":"#,
            r#""fullSlideWeight":"#,
            r#""slideKick":"#,
            r#""softClip":"#,
            r#""gripCompensation":0.0"#,
            r#""rearLockupStrength":"#,
        ] {
            assert!(json.contains(key), "{key} missing from {json}");
        }
    }

    #[test]
    fn the_new_settings_are_bounded() {
        let wild = FfbSettings {
            trail_collapse_deg: 0.0,
            full_slide_weight: 5.0,
            slide_kick: -1.0,
            soft_clip: 9.0,
            rear_lockup_strength: f32::NAN,
            grip_compensation: 3.0,
            ..FfbSettings::default()
        }
        .sanitized();
        assert_eq!(wild.trail_collapse_deg, 4.0);
        assert_eq!(wild.full_slide_weight, 0.9);
        assert_eq!(wild.slide_kick, 0.0);
        assert_eq!(wild.soft_clip, 0.5);
        assert_eq!(wild.rear_lockup_strength, FfbSettings::default().rear_lockup_strength);
        assert_eq!(wild.grip_compensation, 1.0);
    }
}
