// ─── FORCE FEEDBACK SCREEN ──────────────────────────────────────────────────
// Mirrors the original F1 FFB app's cockpit, reskinned in the F1 Coach theme:
//   • A controls band across the top — Wheel Device + Profile.
//   • Below it, two columns:
//       LEFT  = live monitor (wheel torque + clip, output-history scope, the four
//               grip arc-gauges, telemetry grid + driver-input bars)
//       RIGHT = the grouped FFB parameter sliders (with hover hints).
// All data comes from the useFfbEngine hook (Tauri commands + events).

import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createWheelTest } from "../../lib/wheelTest.js";
import { C, FONT, eyebrow, accentBar } from "../../lib/ui/tokens.js";
import { sessionTypeName, clamp } from "../../lib/format.js";
import { inTauri } from "../../lib/env.js";
import { useFfbGauges } from "../../hooks/useFfbEngine.js";

// run_state (from the engine) → status-pill label + colour, mirroring the original.
const RUN_STATE = {
  0: ["WAITING…", C.textDim],
  1: ["CONNECTED", C.green],
  2: ["PAUSED · FFB RELEASED", C.yellow],
  3: ["AI DRIVING · FFB RELEASED", C.yellow],
  4: ["AI START · FFB HELD", C.yellow],
};

const DRIVER_STATUS = { 0: "garage", 1: "flying", 2: "inlap", 3: "outlap", 4: "ontrack" };

// The game's surface codes (Car Telemetry m_surfaceType), as the kerb and
// off-track effects read them — shown so a driver can see what the game reports.
const SURFACE = ["Tarmac", "Kerb", "Concrete", "Rock", "Gravel", "Mud", "Sand", "Grass", "Water", "Cobbles", "Metal", "Ridged"];
const surfaceName = (c) => (c == null ? "--" : SURFACE[c] || `#${c}`);
const surfaceText = (fl, fr) => (fl === fr ? surfaceName(fl) : `${surfaceName(fl)} / ${surfaceName(fr)}`);
const isKerbOrOff = (c) => c != null && c !== 0 && c !== 8;

// FFB parameter groups + sliders — the original's set, order and grouping, with
// its per-control hover hints, plus the tyre-model and renderer additions. kind
// "pct" stores a 0..1 (or 0..2) fraction but displays ×100 as a percentage. A row
// with `when` shows only while `when(settings)` holds — the Classic-only cues hide
// under the aligning model, which replaces them rather than adding to them.
const isAligning = (s) => s.tyreModel === "aligning";
const isClassic = (s) => !isAligning(s);

const PARAM_GROUPS = [
  { title: "STRENGTH", rows: [
    { k: "overallStrength", label: "Overall Strength", kind: "pct", lo: 0, hi: 1,
      hint: "Master GAIN — multiplies all force evenly (scales). Different from Max Output, which only caps the top." },
    { k: "maxOutput", label: "Max Output (Safety)", kind: "pct", lo: 0, hi: 1,
      hint: "Hard CEILING applied last — the wheel can NEVER exceed this (great for a kids profile). Only flattens peaks; doesn't scale everything down. Caps the base's damper too." },
    { k: "maxForceN", label: "Full-Scale Force", kind: "raw", lo: 4000, hi: 20000, step: 100, unit: "N",
      hint: "In-game front-tyre force that fills the wheel to 100% (with Aligning torque: the force times the trail it has left). HIGHER = lighter (more headroom); LOWER = stronger (clips sooner). Scales the force, doesn't cap it." },
    { kind: "autoMaxForce" },
    { k: "gripCompensation", label: "Grip Compensation", kind: "pct", lo: 0, hi: 1,
      readout: (s, g) => (g && g.compGrip > 0 ? `Now: ${TYRE_NAME[g.tyre] || "--"} · grip ${g.compGrip.toFixed(2)} · ×${(g.gripGain || 1).toFixed(2)}` : null),
      hint: "Gives back steering weight lost when grip drops (rain, inters, a damp line), using the grip the app measures from the game's own tyre data. 100% gives back the grip part of the loss: measured, about two thirds of how much lighter the wet is. The rest comes from slower corners and stays, so the wheel still goes a little lighter in low grip. It only ever adds weight, follows a change of conditions over ~15 s, and switches at once when you change tyres. 0 = off. Works with either tyre model." },
  ]},
  { title: "CUES", rows: [
    { k: "tyreModel", label: "Tyre Model", kind: "choice",
      options: [{ value: "classic", label: "Classic" }, { value: "aligning", label: "Aligning torque" }],
      hint: "Classic = the original feel: force follows the front tyres' lateral force, lightened by a cue near the limit. Aligning torque = each front tyre's force times a trail that shrinks as it slips, so the wheel goes light progressively, BEFORE the front lets go. A/B them on the same corner, and run Auto-Set again after switching." },
    { k: "trailCollapseMode", label: "Collapse Angle", kind: "choice", when: isAligning,
      options: [{ value: "fixed", label: "Fixed" }, { value: "auto", label: "Auto" }, { value: "perTyre", label: "Per Tyre" }],
      hint: "Fixed = the Trail Collapse Angle below, always. Auto = learned while you drive from the game's own front-tyre data (slip angle, cornering force, load), so it follows the conditions — measured in the game, about 7° in the dry and 11° in the wet, where the tyre has less grip but lets go later and more gradually. Per Tyre = Auto, but each front tyre gets the angle for the load it carries right now: the loaded outside tyre lets go later than the light inside one (measured in the dry: about 5° at light load up to 8.5° at heavy load), so the wheel stays weighted longer through a fast corner. Until it has seen enough corners driven near the limit, and whenever it isn't sure, Auto uses the angle below, and Per Tyre uses Auto's angle for any load it hasn't learned yet." },
    { k: "trailCollapseDeg", label: "Trail Collapse Angle", kind: "raw", lo: 4, hi: 20, step: 0.5, digits: 1, unit: "deg", when: isAligning,
      hint: "Aligning torque: the slip angle at which a tyre's own trail is gone — about its full-slide angle. LOWER = the wheel lightens earlier and faster; HIGHER = it stays heavy deeper into the corner. Measured in the game: about 7° dry, 11° wet. With Collapse Angle on Auto, this is the angle used until the learned one is trusted." },
    { kind: "slideAngle", when: isAligning },
    { k: "fullSlideWeight", label: "Weight at Full Slide", kind: "pct", lo: 0.2, hi: 0.9, when: isAligning,
      hint: "Aligning torque: how much steering weight is left once the fronts are fully sliding. LOWER = the wheel lightens more as the fronts slip; HIGHER = less. Measured on real laps, this lightening starts from the first degree of slip, well before the tyre's grip peaks, and above about 60% there is no drop past the peak at all — the force just holds. Lower it and the drop arrives early, where most of the grip is still unused. For a clear edge AT the limit, keep this where the wheel feels right and turn on Limit Cue." },
    { k: "gripLossStrength", label: "Grip Loss Feel", kind: "pct", lo: 0, hi: 2, when: isClassic,
      hint: "How strongly front slip lightens the wheel near the limit (>100% = exaggerated). Grip Loss Feel and Understeer Cue are multiplied together into one lightening, so 0 on either turns it off and 200% on one is the same as 200% on the other. At the defaults it takes only about 7% off when the fronts slide — for a clearer edge, use Limit Cue." },
    { k: "understeerStrength", label: "Understeer Cue", kind: "pct", lo: 0, hi: 2, when: isClassic,
      hint: "Wheel lightening as the front slides, concentrated past a fixed 8° front slip (>100% = exaggerated). Multiplied with Grip Loss Feel: the two set one lightening between them. Limit Cue does the same job at the angle the tyres really peak at, learned while you drive." },
    { k: "limitCueOn", label: "Limit Cue", kind: "bool",
      readout: (s, g) => limitReadout(g),
      hint: "Lightens the wheel AT the front tyres' grip limit, so you can feel where it is. The app learns each front tyre's grip curve from the game's own data while you drive, for the load it carries, so the limit moves with the conditions — measured in the game, the front tyres peak at about 5° of slip in the dry and 7.5–8° on inters. Past that angle the extra lock only scrubs speed. Works with either tyre model. Until the curve is learned, it uses Trail Collapse Angle as the guess." },
    { k: "limitCueDepth", label: "Limit Cue Depth", kind: "pct", lo: 0, hi: 0.6, when: (s) => s.limitCueOn,
      hint: "How much steering force goes once the fronts are past their peak grip. 25% is clear without feeling like a failure. The drop is smooth: it builds over the last few percent of grip and is complete a little past the peak, then holds while you stay there." },
    { k: "limitCueOnset", label: "Limit Cue Onset", kind: "pct", lo: 0.6, hi: 1.2, when: (s) => s.limitCueOn,
      hint: "Where the drop starts, as a share of the slip angle at peak grip. 90% = it begins just before the peak, as a warning, and is complete by 130%. LOWER = an earlier warning; HIGHER = only once you are already past the peak." },
    { k: "oversteerStrength", label: "Oversteer Cue", kind: "pct", lo: 0, hi: 1,
      hint: "Counter-kick when the rear breaks away." },
    { k: "slideKick", label: "Slide-Onset Kick", kind: "pct", lo: 0, hi: 1,
      hint: "EXPERIMENTAL. A countersteer nudge as the rear STARTS to slide, from how fast the car is turning sideways — earlier than the Oversteer Cue, which builds with how far sideways it already is. Silent once you're catching it. 0 = off." },
    { k: "peakEmphasis", label: "Peak Load-Up", kind: "pct", lo: 0, hi: 1, when: isClassic,
      hint: "EXPERIMENTAL. Extra weight just before the grip limit so breakaway is a build-then-release. Can add clipping — watch the CLIP meter. 0 = off." },
  ]},
  { title: "RUMBLE EFFECTS",
    note: "Vibration cues. Device sine needs a base with the sine (periodic) FFB effect — most direct-drive and belt bases have it. Software works on any base. “Test rumble” in the Wheel Device panel plays through whichever renderer is selected.",
    rows: [
      { k: "rumbleRenderer", label: "Renderer", kind: "choice",
        options: [{ value: "device", label: "Device sine" }, { value: "software", label: "Software" }],
        hint: "Device sine = the base's own vibration effect (the original): one pitch at a time, fixed when a rumble starts. Software = vibration mixed into the main force: front and rear tyre lockup, wheelspin and front tyre scrub each keep their own pitch, and the pitch rises with severity. Software needs a high Update Rate (360 Hz is best) and a low reconstruction filter on the base." },
      { k: "lockupStrength", label: "Front Tyre Lockup", kind: "pct", lo: 0, hi: 1, when: (s) => s.lockupOn !== false,
        hint: "Front-wheel lockup vibration under braking. Reads whichever front wheel is locking harder, so a one-wheel lock is felt in full." },
      { k: "lockupHz", label: "Front Lockup Pitch", kind: "raw", lo: 10, hi: 60, step: 1, unit: "Hz", when: (s) => s.lockupOn !== false,
        hint: "Vibration frequency of Front Tyre Lockup (severity adds up to +30% on top). Tune until a lockup feels like a sharp judder, clearly faster than Wheelspin Pitch." },
      { k: "rearLockupStrength", label: "Rear Tyre Lockup", kind: "pct", lo: 0, hi: 1, when: (s) => s.rearLockupOn !== false,
        hint: "Judder when a REAR wheel locks — usually a downshift or a lift with too much engine braking, so it works with the brake untouched. 0 = off." },
      { k: "rearLockupHz", label: "Rear Lockup Pitch", kind: "raw", lo: 5, hi: 60, step: 1, unit: "Hz", when: (s) => s.rearLockupOn !== false,
        hint: "Vibration frequency of Rear Tyre Lockup (severity adds up to +30% on top). Set it apart from Front Lockup Pitch to tell a rear lock from a front one by feel. Before this setting existed it was always 0.8× the front pitch, which is where it starts. With the Device sine renderer one pitch plays at a time, so it is heard when the rear lock is the strongest cue." },
      { k: "wheelspinStrength", label: "Wheelspin Rumble", kind: "pct", lo: 0, hi: 1, when: (s) => s.wheelspinOn !== false,
        hint: "Rear-wheel spin vibration on power. Reads whichever rear wheel is spinning harder — usually the inside one on exit." },
      { k: "wheelspinHz", label: "Wheelspin Pitch", kind: "raw", lo: 5, hi: 40, step: 1, unit: "Hz", when: (s) => s.wheelspinOn !== false,
        hint: "Vibration frequency of the wheelspin rumble (severity adds up to +30% on top). Keep it well below the lockup pitches so the effects feel distinct — a slow axle tramp vs a fast brake judder." },
      { k: "scrubStrength", label: "Front Tyre Scrub", kind: "pct", lo: 0, hi: 1, when: (s) => s.scrubOn !== false,
        hint: "Vibration when the front tyres slide past grip — marks the understeer limit on a separate channel from the wheel going light. When it starts is set by Scrub Trigger." },
      { k: "scrubTrigger", label: "Scrub Trigger", kind: "choice", when: (s) => s.scrubOn !== false,
        options: [{ value: "fixed", label: "Fixed" }, { value: "limit", label: "Tyre limit" }],
        hint: "Fixed = the original: once the two front tyres' average slip passes 5.2°, at cornering load. That is about the peak in the dry, but on inters the tyres peak at 8–10°, so it buzzes through ordinary wet corners. Tyre limit = once the front tyres pass the angle where their own learned grip curve peaks (the same point as Limit Cue), weighted towards the loaded tyre, dry or wet." },
      { k: "scrubHz", label: "Scrub Pitch", kind: "raw", lo: 20, hi: 70, step: 1, unit: "Hz", when: (s) => s.scrubOn !== false,
        hint: "Vibration frequency of Front Tyre Scrub (severity adds up to +30% on top). A mid buzz — sits between the slow wheelspin tramp and the fast lockup judder." },
  ]},
  { title: "ROAD & KERBS",
    emptyNote: "Switch Kerbs or Off-track on in the EFFECTS panel to tune them here.",
    rows: [
      { k: "kerbStrength", label: "Kerb Rumble", kind: "pct", lo: 0, hi: 1, when: (s) => s.kerbOn,
        hint: "Vibration while a wheel is on a kerb or rumble strip — strongest with a front wheel on it. The pitch follows your speed over the ridges, so a fast kerb buzzes and a slow one thumps." },
      { k: "surfaceStrength", label: "Off-track Texture", kind: "pct", lo: 0, hi: 1, when: (s) => s.surfaceOn,
        hint: "The feel of what is under the wheels off the track: gravel and sand coarse, grass soft and low, concrete faint. Tells you a wheel has dropped off before you see it." },
    ]},
  { title: "EVENTS",
    emptyNote: "Switch Gear Shifts, ABS Pulse or Tyre Damage on in the EFFECTS panel to tune them here.",
    rows: [
      { k: "shiftStrength", label: "Gear Shift", kind: "pct", lo: 0, hi: 1, when: (s) => s.shiftOn,
        hint: "A short pulse on every gear change, a little firmer on a downshift." },
      { k: "absStrength", label: "ABS Pulse", kind: "pct", lo: 0, hi: 1, when: (s) => s.absOn,
        hint: "A 15 Hz pulse while ABS is working: ABS assist on, on the brakes, and a front tyre past the slip ABS holds it at — the feel of a real ABS pedal, in your hands. Needs ABS on in the game's assists. The slip it starts at is a first guess: export a trace after a lap with ABS on to check it." },
      { k: "tyreDamageStrength", label: "Tyre Damage", kind: "pct", lo: 0, hi: 1, when: (s) => s.tyreDamageOn,
        hint: "A thump once per revolution of a damaged front tyre, so its rate follows that wheel's speed. Grows with the damage the game reports — from 5%, full at 50%. It pushes the wheel both ways equally, so it never pulls to one side." },
    ]},
  { title: "COACHING",
    emptyNote: "Switch Brake Marker on in the EFFECTS panel to tune it here.",
    rows: [
      { k: "brakeTickStrength", label: "Brake Marker", kind: "pct", lo: 0, hi: 1, when: (s) => s.brakeTickOn,
        hint: "A short tap in the wheel as you pass each brake point of your reference lap — the same points the radio calls, at the point itself rather than ahead of it. Silent with no reference loaded, or one the coach won't use (another circuit, dry vs wet, another compound), and in the pit lane." },
    ]},
  { title: "STEERING COLUMN",
    emptyNote: "Switch Low-speed Weight, Speed Damping or Braking on Base on in the EFFECTS panel to tune them here.",
    rows: [
      { k: "brakingStrength", label: "Braking Weight", kind: "pct", lo: 0, hi: 1,
        hint: "Adds damping under braking — the wheel gets heavier to TURN while you're on the brakes. Felt as you steer (trail-braking). If it oscillates, tick Invert Braking Weight." },
      { k: "brakingInvert", label: "Invert Braking Weight", kind: "bool", when: (s) => !s.brakeDamperOn,
        hint: "Flip Braking Weight direction if the wheel pulls AWAY from centre under braking instead of firming up." },
      { kind: "text", when: (s) => s.brakeDamperOn,
        text: "Braking on Base: Braking Weight now firms up the base's damper under braking instead of pushing on the wheel itself — no lag, and nothing to invert." },
      { k: "lowSpeedStrength", label: "Low-speed Weight", kind: "pct", lo: 0, hi: 1, when: (s) => s.lowSpeedOn,
        hint: "Steering weight when the car is barely moving, where the tyres scrub hardest — instead of a limp wheel. Rendered by the base's own friction effect, so it has no lag; fades out by 60 km/h." },
      { k: "speedDampingStrength", label: "Speed Damping", kind: "pct", lo: 0, hi: 1, when: (s) => s.speedDampingOn,
        hint: "Damping that firms up with speed (steadier on the straights) and eases off as the front tyres slide. Apart from this and Braking on Base the app adds no damper: for plain damping everywhere, use your wheel base's own Damper setting." },
    ]},
  { title: "OUTPUT", rows: [
    { k: "softClip", label: "Soft Clip", kind: "pct", lo: 0, hi: 0.5,
      hint: "Rounds off the top of the force range instead of flattening it at 100%, so peaks keep their shape on a strong wheel run near the limit. 0 = off (a hard limit). Try it if the CLIP meter lights often." },
    { k: "smoothing", label: "Smoothing", kind: "pct", lo: 0, hi: 0.5,
      hint: "Latency-vs-smoothness trade: higher = smoother but laggier (up to ~40ms at max). Keep low for the crispest feel; raise to calm DD oscillation. If your base has its own smoothing (Simucube: Reconstruction filter), keep that low (0–1) — its lag adds to this one." },
    { k: "smootherShape", label: "Smoother", kind: "choice",
      options: [{ value: "twoPole", label: "Two-pole" }, { value: "bessel", label: "Bessel" }],
      hint: "The shape of the Smoothing filter — both delay the force by the same amount at the same Smoothing. Two-pole = the original; it never overshoots. Bessel = buries the game's 60 Hz grain a little better (measured on real laps: 2–5% smoother at the default Smoothing, or ~0.6 ms less delay for the same smoothness) for a 0.4% overshoot. A small difference — A/B it on the same corner." },
    { kind: "latency" },
    { k: "minForce", label: "Min Force", kind: "pct", lo: 0, hi: 0.3,
      hint: "Lifts small forces past a wheel deadzone. Raise for belt/gear wheels; 0 for direct drive." },
    { k: "softStartSec", label: "Soft Start", kind: "raw", lo: 0, hi: 2, step: 0.05, unit: "s",
      hint: "Ease force in over this long after connecting / unpausing." },
    { k: "ttStartHoldSec", label: "AI Start Hold", kind: "raw", lo: 0, hi: 10, step: 0.5, unit: "s",
      hint: "SAFETY (Time Trial / One-Shot & Hot-Lap Qualifying). Force is held OFF for this long after a lap start so unexpected forces can't catch your hands. 0 = off. Doesn't affect race starts or a mid-lap unpause." },
    { k: "runUpReleaseM", label: "Flying-Lap Release", kind: "raw", lo: 100, hi: 2000, step: 50, unit: "m",
      hint: "SAFETY (GP-weekend Qualifying flying lap). Force is held OFF during the AI run-up and restored when the car is this many metres before the start/finish line. Raise it if feedback returns too late; lower it if force comes back while the AI is still driving." },
    { k: "ffbUpdateHz", label: "Update Rate", kind: "raw", lo: 30, hi: 360, step: 1, unit: "Hz",
      hint: "How often the wheel is updated — independent of the game's ~60 Hz telemetry, which is what the smoothing runs against. 200–360 Hz suits direct-drive bases; lower it if a belt/gear wheel drops force at high rates." },
    { k: "invertForce", label: "Invert Force Direction", kind: "bool",
      hint: "Flip wheel pull direction if torque fights your steering." },
  ]},
];

// ── Small building blocks ──
const panel = { background: C.surface, border: `1px solid ${C.line}`, borderRadius: 12, padding: "14px 16px", display: "flex", flexDirection: "column", gap: 10 };

function PanelTitle({ children, right, rightColor = C.textMuted }) {
  return (
    <div>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
        <span style={eyebrow}>{children}</span>
        {right ? <span style={{ fontFamily: FONT.mono, fontSize: 11, fontWeight: 800, color: rightColor }}>{right}</span> : null}
      </div>
      <div style={{ height: 1, background: C.line, marginTop: 9 }} />
    </div>
  );
}

// A real switch (role="switch" on a button). It was a span with an onClick — the
// master FFB enable among them — so none of these could be reached by keyboard or
// read as a switch. `label` names it for a screen reader; minHeight 0 keeps the
// 19px track from being stretched by the coarse-pointer tap floor.
function Toggle({ on, onClick, label }) {
  return (
    <button type="button" role="switch" aria-checked={!!on} aria-label={label} onClick={onClick}
      style={{ width: 34, height: 19, minHeight: 0, padding: 0, border: "none", flex: "none", borderRadius: 11, background: on ? C.blue : C.borderInput, position: "relative", transition: "background .15s", display: "inline-block", cursor: "pointer" }}>
      <span style={{ position: "absolute", top: 2, left: on ? 17 : 2, width: 15, height: 15, borderRadius: "50%", background: "#fff", transition: "left .15s" }} />
    </button>
  );
}

const miniBtn = (extra = {}) => ({ padding: "6px 11px", borderRadius: 7, border: `1px solid ${C.borderInput}`, background: C.inset, color: C.textBody, fontSize: 11, fontWeight: 700, letterSpacing: 0.3, cursor: "pointer", fontFamily: FONT.ui, ...extra });

// Bipolar wheel-torque bar (blue right / orange left, red at clip), with rails.
function TorqueBar({ value }) {
  const v = clamp(value || 0, -1, 1);
  const clipping = Math.abs(v) > 0.98;
  const col = clipping ? C.red : v >= 0 ? C.blue : C.orange;
  const half = Math.abs(v) * 50;
  return (
    <div>
      <div style={{ position: "relative", height: 26, borderRadius: 5, background: C.inset, overflow: "hidden" }}>
        <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: "4%", background: "rgba(255,77,94,.16)" }} />
        <div style={{ position: "absolute", right: 0, top: 0, bottom: 0, width: "4%", background: "rgba(255,77,94,.16)" }} />
        <div style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: 1, background: "rgba(232,236,245,.28)" }} />
        <div style={{ position: "absolute", top: 3, bottom: 3, background: col, borderRadius: 2, transition: "all .05s linear", left: v >= 0 ? "50%" : `${50 - half}%`, width: `${half}%` }} />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", fontFamily: FONT.mono, fontSize: 9, color: C.textFaint, marginTop: 3 }}>
        <span>−FULL</span><span>0</span><span>+FULL</span>
      </div>
    </div>
  );
}

// Rolling output-history oscilloscope (client-side ring buffer).
const SCOPE_N = 200;
// "effects" is the road & kerb and event effects' level (an envelope, 0..1).
const SCOPE_CHANNELS = ["torque", "friction", "rumble", "effects"];
function Scope({ gauges, channel }) {
  const buf = useRef({ torque: new Array(SCOPE_N).fill(0), friction: new Array(SCOPE_N).fill(0), rumble: new Array(SCOPE_N).fill(0), effects: new Array(SCOPE_N).fill(0) });
  useEffect(() => {
    if (!gauges) return;
    const b = buf.current;
    for (const ch of SCOPE_CHANNELS) {
      b[ch].push(gauges[ch] || 0);
      if (b[ch].length > SCOPE_N) b[ch].shift();
    }
  }, [gauges]);
  const data = buf.current[channel];
  const bipolar = channel === "torque";
  const W = 100, H = 40;
  const pts = data.map((v, i) => {
    const x = (i / (SCOPE_N - 1)) * W;
    const norm = bipolar ? (clamp(v, -1, 1) + 1) / 2 : clamp(v, 0, 1);
    const y = H - norm * H;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  }).join(" ");
  const color = channel === "torque" ? C.blue : channel === "effects" ? C.green : C.cyan;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ width: "100%", height: 96, background: "#0a0d13", borderRadius: 6 }}>
      {bipolar && <line x1="0" y1={H / 2} x2={W} y2={H / 2} stroke="rgba(232,236,245,.14)" strokeWidth="0.4" />}
      <polyline points={pts} fill="none" stroke={color} strokeWidth="0.9" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// 270° arc gauge (opening at the bottom), matching the original. `max` widens
// the range past 100% (the readout stays a percentage), and `mark` ticks a value
// on the dial.
function ArcGauge({ label, value, color, size = 100, max = 1, mark = null, hint = null }) {
  const pctVal = clamp(value || 0, 0, max);
  const v = pctVal / max;
  const cx = size / 2, cy = size / 2, r = size * 0.38;
  const START = 135, SWEEP = 270;
  const polar = (deg) => { const a = (deg * Math.PI) / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
  const arc = (frac) => {
    const a1 = START + SWEEP * frac;
    const [x0, y0] = polar(START);
    const [x1, y1] = polar(a1);
    const large = SWEEP * frac > 180 ? 1 : 0;
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  return (
    <svg width={size} height={size} style={{ overflow: "visible" }}>
      {hint ? <title>{hint}</title> : null}
      <path d={arc(1)} stroke={C.borderStrong} strokeWidth="6" fill="none" strokeLinecap="round" />
      {v > 0.005 && <path d={arc(v)} stroke={color} strokeWidth="6" fill="none" strokeLinecap="round" />}
      {mark != null && (() => {
        const a = ((START + SWEEP * clamp(mark / max, 0, 1)) * Math.PI) / 180;
        const [r0, r1] = [r - 7, r + 7];
        return <line x1={cx + r0 * Math.cos(a)} y1={cy + r0 * Math.sin(a)} x2={cx + r1 * Math.cos(a)} y2={cy + r1 * Math.sin(a)} stroke={C.textHi} strokeWidth="1.5" />;
      })()}
      <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" fontFamily={FONT.mono} fontSize="15" fontWeight="800" fill={C.textHi}>{Math.round(pctVal * 100)}%</text>
      <text x={cx} y={cy + r * 0.78} textAnchor="middle" fontFamily={FONT.ui} fontSize="9" fontWeight="700" letterSpacing="1" fill={color}>{label}</text>
    </svg>
  );
}

function StatCell({ label, value, color = C.textBody }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 9, letterSpacing: 1, color: C.textDim, textTransform: "uppercase" }}>{label}</span>
      <span style={{ fontFamily: FONT.mono, fontSize: 13, fontWeight: 800, color }}>{value}</span>
    </div>
  );
}

function InputBar({ label, value, color, bipolar = false }) {
  const v = clamp(value || 0, bipolar ? -1 : 0, 1);
  const half = Math.abs(v) * 50;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
      <span style={{ width: 30, fontSize: 10, fontWeight: 700, color: C.textMuted }}>{label}</span>
      <div style={{ position: "relative", flex: 1, height: 9, borderRadius: 3, background: C.inset, overflow: "hidden" }}>
        {bipolar && <div style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: 1, background: "rgba(232,236,245,.25)" }} />}
        {bipolar
          ? <div style={{ position: "absolute", top: 0, bottom: 0, background: color, left: v >= 0 ? "50%" : `${50 - half}%`, width: `${half}%` }} />
          : <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, background: color, width: `${clamp(v, 0, 1) * 100}%` }} />}
      </div>
      <span style={{ width: 30, textAlign: "right", fontFamily: FONT.mono, fontSize: 11, color: C.textMid }}>{Math.round(v * 100)}</span>
    </div>
  );
}

// One tuning row: percentage / raw-unit slider, a two-way choice, or a toggle.
// The row carries the original's hint as a native hover tooltip.
function ParamRow({ row, settings, setSetting }) {
  if (row.kind === "choice") {
    const active = settings[row.k];
    return (
      <div title={row.hint} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "3px 0" }}>
        <span style={{ fontSize: 12, color: C.textBody }}>{row.label}</span>
        <div style={{ display: "flex", gap: 4 }}>
          {row.options.map((o) => (
            <button key={o.value} onClick={() => setSetting(row.k, o.value)} style={miniBtn({
              padding: "5px 10px", color: active === o.value ? C.blue : C.textFaint,
              border: `1px solid ${active === o.value ? C.blue : "transparent"}`,
              background: active === o.value ? "rgba(54,113,198,.12)" : "transparent",
            })}>{o.label}</button>
          ))}
        </div>
      </div>
    );
  }
  if (row.kind === "bool") {
    return (
      <div title={row.hint} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "3px 0" }}>
        <span style={{ fontSize: 12, color: C.textBody }}>{row.label}</span>
        <Toggle on={!!settings[row.k]} onClick={() => setSetting(row.k, !settings[row.k])} label={row.label} />
      </div>
    );
  }
  const pct = row.kind === "pct";
  const raw = settings[row.k] ?? 0;
  const val = pct ? raw * 100 : raw;
  const min = pct ? row.lo * 100 : row.lo;
  const max = pct ? row.hi * 100 : row.hi;
  const step = pct ? 1 : row.step;
  const digits = row.digits ?? (row.step < 1 ? 2 : 0);
  const disp = pct ? `${Math.round(val)}%` : `${digits > 0 ? val.toFixed(digits) : Math.round(val)}${row.unit ? " " + row.unit : ""}`;
  return (
    <div title={row.hint} style={{ display: "flex", flexDirection: "column", gap: 4, padding: "2px 0" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <span style={{ fontSize: 12, color: C.textBody }}>{row.label}</span>
        <span style={{ fontFamily: FONT.mono, fontSize: 12, fontWeight: 800, color: C.cyan }}>{disp}</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={val} title={row.hint}
        onChange={(e) => { const nv = parseFloat(e.target.value); setSetting(row.k, pct ? nv / 100 : nv); }}
        style={{ width: "100%", accentColor: C.blue, cursor: "pointer" }} />
    </div>
  );
}

// ── The EFFECTS board: every optional effect on one switch each ──
// One click adds or removes an effect without touching its tuning: the switch is
// its own setting (`…On`), separate from the strength slider, which is shown in
// the parameter groups below only while the effect is on.
const EFFECT_TOGGLES = [
  { title: "TYRE RUMBLE", items: [
    { k: "lockupOn", label: "Front Tyre Lockup", hint: "Judder when a front wheel locks under braking." },
    { k: "rearLockupOn", label: "Rear Tyre Lockup", hint: "Judder when a rear wheel locks on a downshift or lift." },
    { k: "wheelspinOn", label: "Wheelspin", hint: "Rumble when a rear wheel spins on power." },
    { k: "scrubOn", label: "Front Tyre Scrub", hint: "Buzz when the front tyres slide past their grip." },
  ]},
  { title: "ROAD & KERBS", items: [
    { k: "kerbOn", label: "Kerbs", hint: "Rumble on kerbs and rumble strips, pitched by speed." },
    { k: "surfaceOn", label: "Off-track", hint: "Texture of grass, gravel, sand and the rest off the track." },
  ]},
  { title: "EVENTS", items: [
    { k: "shiftOn", label: "Gear Shifts", hint: "A pulse on every gear change." },
    { k: "absOn", label: "ABS Pulse", hint: "A pulse while ABS is working (needs ABS on in the game's assists)." },
    { k: "tyreDamageOn", label: "Tyre Damage", hint: "A thump every revolution of a damaged front tyre." },
  ]},
  { title: "COACHING", items: [
    { k: "brakeTickOn", label: "Brake Marker", hint: "A tap in the wheel at each brake point of your reference lap — the points the radio calls." },
  ]},
  { title: "STEERING COLUMN", items: [
    { k: "lowSpeedOn", label: "Low-speed Weight", hint: "Weight at a crawl instead of a limp wheel (the base's friction effect)." },
    { k: "speedDampingOn", label: "Speed Damping", hint: "Damper that firms with speed and eases as the fronts slide." },
    { k: "brakeDamperOn", label: "Braking on Base", hint: "Braking Weight rendered by the base's damper: no lag, nothing to invert." },
  ]},
];

// The tyre-rumble switches default ON (an old setting without the key reads as on);
// everything else defaults OFF.
const isOn = (settings, k) => (EFFECT_TOGGLES[0].items.some((i) => i.k === k) ? settings[k] !== false : !!settings[k]);

function EffectsPanel({ settings, setSetting }) {
  const onCount = EFFECT_TOGGLES.reduce((n, grp) => n + grp.items.filter((i) => isOn(settings, i.k)).length, 0);
  return (
    <div style={panel}>
      <PanelTitle right={`${onCount} ON`} rightColor={onCount ? C.blue : C.textFaint}>EFFECTS</PanelTitle>
      {EFFECT_TOGGLES.map((grp) => (
        <div key={grp.title} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span style={{ fontSize: 9.5, letterSpacing: 1.5, color: C.textDim, fontWeight: 700 }}>{grp.title}</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {grp.items.map((it) => {
              const on = isOn(settings, it.k);
              return (
                <button key={it.k} type="button" aria-pressed={on} title={it.hint}
                  onClick={() => setSetting(it.k, !on)}
                  style={miniBtn({
                    display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 10px",
                    color: on ? "#fff" : C.textFaint,
                    border: `1px solid ${on ? C.blue : C.borderInput}`,
                    background: on ? "rgba(54,113,198,.22)" : "transparent",
                  })}>
                  <span style={{ width: 7, height: 7, borderRadius: "50%", flex: "none", background: on ? C.blue : C.borderStrong }} />
                  {it.label}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <div style={{ fontSize: 10, color: C.textDim, lineHeight: 1.6 }}>
        Click to add or remove an effect — its strength is kept for when you turn it back on, and is set in FFB PARAMETERS below.
      </div>
    </div>
  );
}

// Export trace, with its outcome on screen. The export used to swallow every
// result, so a driver pressing it mid-session could not tell whether anything
// had happened, or where the file went.
function TraceExport({ exportTrace }) {
  const [state, setState] = useState(null); // null · { busy } · exportTrace's result
  const run = async () => {
    setState({ busy: true });
    // The Save dialog is the one step that waits on the driver; if it's been a
    // few seconds, say where it might be rather than look stuck.
    const slow = setTimeout(() => setState((s) => (s?.busy ? { busy: true, slow: true } : s)), 4000);
    const r = await exportTrace();
    clearTimeout(slow);
    setState(r.reason === "cancelled" ? null : r);
  };
  let msg = "Trace: the last ~45 s of driving with the wheel open + ~4.5 min of tyre data. Pausing doesn't use any of it up.";
  let detail = null;
  let color = C.textDim;
  if (state?.busy) {
    msg = state.slow ? "Waiting for the Save dialog. If you can't see it, it may be behind the game." : "Saving…";
    color = C.textMuted;
  } else if (state?.ok) {
    msg = `Saved to ${state.path}`;
    detail = `${state.tyre} tyre frames · ${state.samples} output samples · ${(state.bytes / 1e6).toFixed(1)} MB`;
    color = C.green;
  } else if (state?.reason === "empty") {
    msg = "Nothing recorded yet: drive a few corners first.";
    color = C.yellow;
  } else if (state?.reason === "error") {
    msg = `Couldn't save the trace: ${state.error}`;
    color = C.red;
  }
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <span style={{ fontSize: 10, color, lineHeight: 1.5, minWidth: 0, overflowWrap: "anywhere" }}>
        {msg}
        {detail ? <><br /><span style={{ color: C.textDim }}>{detail}</span></> : null}
      </span>
      <button onClick={run} disabled={!!state?.busy}
        style={miniBtn({ padding: "5px 9px", flex: "none", opacity: state?.busy ? 0.5 : 1 })}>Export trace</button>
    </div>
  );
}

// The front-limit colour bands, shared with the lap's front-grip colouring:
// under 85% unused grip, to 100% at the limit, then past it.
function limitColor(v) {
  return v > 1.1 ? C.red : v > 1.0 ? C.yellow : v >= 0.85 ? C.green : C.cyan;
}

// The Limit Cue row's live line: where each front tyre peaks right now.
function limitReadout(g) {
  const [fl, fr] = Array.isArray(g?.limitDeg) ? g.limitDeg : [0, 0];
  if (!(fl > 0) && !(fr > 0)) return null;
  const sure = (g.slideConf || 0) >= 0.5;
  return `Peak grip at FL ${fl.toFixed(1)}° · FR ${fr.toFixed(1)}°${sure ? "" : " (guess: still learning)"} · now ${Math.round((g.frontLimit || 0) * 100)}%`;
}

// The tyre types the learner keeps apart (telemetry::state::TYRE_*).
const TYRE_NAME = ["--", "Slicks", "Inters", "Wets"];

// The learner's load bands, lightest first (slide_angle::BAND_LOADS_N), in kN.
const BAND_KN = ["1.5", "3", "4.5", "6"];

// What the Auto collapse angle has learned from the front tyres, overall and by
// load. Shown in Fixed mode too, so a driver can see what Auto or Per Tyre would
// use before switching to it.
function SlideAngleRow({ settings, gauges, onRelearn }) {
  const learned = gauges.slideLearnedDeg || 0;
  const sure = Math.round((gauges.slideConf || 0) * 100);
  const mode = settings.trailCollapseMode;
  const auto = mode === "auto" || mode === "perTyre";
  const [fl, fr] = Array.isArray(gauges.collapseDeg) ? gauges.collapseDeg : [0, 0];
  const bands = (gauges.slideBandDeg || []).map((d, i) => ((gauges.slideBandConf || [])[i] > 0.5 && d > 0 ? d : 0));
  const deg = (d) => (d > 0 ? `${d.toFixed(1)}°` : "--");
  const inUse = mode === "perTyre" ? `FL ${deg(fl)} · FR ${deg(fr)}` : deg(fl);
  return (
    <div title={"What Auto has worked out from the game's front-tyre data: the slip angle at which the tyres fully slide, how sure it is, and the peak grip (cornering force ÷ load) the same fit gives. "
      + "Slicks, inters and full wets are learned separately, so a tyre change switches to that tyre's own memory at once. "
      + "By load is the same thing learned separately at four tyre loads, light to heavy, which is what Per Tyre uses: -- is a load it isn't sure about yet, where it uses the single angle instead. "
      + "It only learns from corners taken on tarmac at speed, off the brakes, and only trusts itself once you've used a good part of the tyre. "
      + "Relearn forgets it: use it after changing car or circuit. Demo mode's tyre forces are made up from g-forces, so nothing it learns there means anything."}
      style={{ display: "flex", alignItems: "center", gap: 8, background: C.inset, borderRadius: 8, padding: "8px 10px" }}>
      <span style={{ flex: 1, fontSize: 11, color: C.textMuted, fontFamily: FONT.mono, lineHeight: 1.6 }}>
        {learned > 0
          ? `Learned ${learned.toFixed(1)}° · ${sure}% sure · grip ${(gauges.tyreGrip || 0).toFixed(2)}${gauges.tyre ? ` · ${TYRE_NAME[gauges.tyre]}` : ""}`
          : "Learning: drive some corners near the limit"}
        {bands.some((d) => d > 0) && (
          <>
            <br />
            <span style={{ color: mode === "perTyre" ? C.textMuted : C.textDim }}>
              By load: {bands.map((d, i) => `${BAND_KN[i]}kN ${deg(d)}`).join(" · ")}
            </span>
          </>
        )}
        <br />
        <span style={{ color: auto ? C.blue : C.textDim }}>
          In use: {inUse}{auto ? "" : " (Fixed)"}
        </span>
      </span>
      <button onClick={onRelearn} style={miniBtn({ padding: "5px 9px" })}>Relearn</button>
    </div>
  );
}

// A line under a row when the open wheel or the current settings stop that row
// doing what it says. A refused damper used to be silent: the slider moved and
// nothing changed, on a Simucube, for as long as the engine existed.
function rowNote(row, settings, status) {
  const noDamper = status.deviceOpen && status.damper === false;
  if ((row.k === "speedDampingStrength" || (row.kind === "text" && settings.brakeDamperOn)) && noDamper) {
    return "This base refused the damper effect, so this does nothing on it.";
  }
  if (row.k === "lowSpeedStrength" && status.deviceOpen && status.friction === false) {
    return status.damper === false
      ? "This base has neither a friction nor a damper effect, so there is nothing to render the weight with."
      : "This base has no friction effect, so the weight goes through its damper instead — felt only while the wheel moves.";
  }
  if (row.k === "rumbleRenderer") {
    if (settings.rumbleRenderer !== "software" && status.deviceOpen && status.sine === false) {
      return "This base has no sine effect — switch to Software to feel the rumble cues.";
    }
    const hz = settings.ffbUpdateHz || 200;
    if (settings.rumbleRenderer === "software" && hz < 200) {
      return `At ${hz} Hz the software rumble's pitch is capped at ${Math.round(0.4 * hz)} Hz — raise Update Rate (360 Hz is best) for a crisp vibration.`;
    }
  }
  return null;
}

// Live estimate of the delay between the game's physics and the wheel command.
// Terms: the game's frame interval (half a physics frame — what ANY wheel driven
// from 60 Hz frames is behind on average; holding each frame costs the same, so
// it is labelled as the game's, not as a cost of the reconstruction, which reads
// its curve at that same half frame — `RENDER_DELAY_FRAC` in predictor.rs), the
// smoothing group delay (tau = smoothing × 80 ms), and half an output tick. The
// measured frame rate is preferred where the gauges carry it.
function LatencyRow({ settings, gauges }) {
  const frameHz = (gauges?.motionHz || 0) > 10 ? gauges.motionHz : 60;
  const frames = 0.5 * (1000 / frameHz);
  const smoothing = (settings.smoothing || 0) * 80;
  const tick = 1000 / (2 * (settings.ffbUpdateHz || 200));
  const total = frames + smoothing + tick;
  const part = (v) => v.toFixed(1);
  return (
    <div title="Estimated delay between the game's physics and the wheel. Frames: the game sends a new force only ~60 times a second, so any wheel driven from it is half a frame behind on average — holding each frame until the next costs exactly the same. The smooth curve the app draws through the frames adds nothing to it; it only removes the 60 steps a second. Smoothing and tick are the parts you control (Smoothing and Update Rate). Excludes the game's own FFB pipeline and the base's USB/firmware delay."
      style={{ display: "flex", flexDirection: "column", gap: 3, background: C.inset, borderRadius: 8, padding: "8px 10px" }}>
      <span style={{ fontFamily: FONT.mono, fontSize: 11, fontWeight: 800, color: C.textMuted }}>
        EST. CHAIN LATENCY ≈ {part(total)} ms
      </span>
      <span style={{ fontFamily: FONT.mono, fontSize: 10, color: C.textFaint }}>
        {Math.round(frameHz)} Hz frames {part(frames)} + smoothing {part(smoothing)} + tick {part(tick)} ms
      </span>
    </div>
  );
}

export default function FfbScreen({ ffb }) {
  const {
    settings, setSetting, resetSettings, status, devices, refreshDevices,
    openDevice, closeDevice, resetPeak, relearnSlideAngle, exportTrace, enabled, setEnabled,
    profiles, activeProfile, dirty, saveProfileAs, saveActive, loadProfile, deleteProfile,
  } = ffb;
  // Subscribed here (not in useFfbEngine) so the ~30 Hz gauge stream only
  // re-renders this screen while it's mounted — never the whole app.
  const gauges = useFfbGauges();
  const [scopeCh, setScopeCh] = useState("torque");
  const [newProfile, setNewProfile] = useState("");
  const [testError, setTestError] = useState("");
  const test = useMemo(() => createWheelTest(
    (action, id) => invoke("ffb_test", { action, id }),
    (e) => setTestError(String(e?.message || e)),
  ), []);
  const canTest = enabled && status.deviceOpen && status.healthy;
  useEffect(() => {
    if (!canTest) return;
    window.addEventListener("blur", test.stop);
    window.addEventListener("pagehide", test.stop);
    document.addEventListener("visibilitychange", test.stop);
    return () => {
      test.stop();
      window.removeEventListener("blur", test.stop);
      window.removeEventListener("pagehide", test.stop);
      document.removeEventListener("visibilitychange", test.stop);
    };
  }, [canTest, status.activeIndex, test]);
  const holdTest = (action) => ({
    disabled: !canTest,
    onPointerDown(e) {
      if (!e.isPrimary || e.button !== 0 || !canTest) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      setTestError("");
      test.start(action);
    },
    onPointerMove(e) {
      const r = e.currentTarget.getBoundingClientRect();
      if (!(e.buttons & 1) || e.clientX < r.left || e.clientX > r.right ||
          e.clientY < r.top || e.clientY > r.bottom) test.stop();
    },
    onPointerUp: test.stop, onPointerCancel: test.stop, onLostPointerCapture: test.stop,
    onBlur: test.stop, onContextMenu: test.stop,
  });

  const g = gauges || {};
  const [stateLabel, stateColor] = RUN_STATE[g.runState ?? 0] || RUN_STATE[0];
  const clipPct = (g.clip || 0) * 100;
  const clipColor = clipPct < 2 ? C.textMuted : clipPct < 15 ? C.yellow : C.red;
  const torque = g.torque || 0;
  const rumbleTxt = (g.rumble || 0) > 0.005 ? `${(g.rumble).toFixed(2)} @ ${Math.round(g.rumbleHz || 0)}Hz` : (g.rumble || 0).toFixed(2);
  const profileNames = Object.keys(profiles);

  // ── Wheel Device panel (used in the top controls band) ──
  const devicePanel = (
    <div style={panel}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={eyebrow}>WHEEL DEVICE</span>
        <button onClick={refreshDevices} style={miniBtn()}>Rescan</button>
      </div>
      <div style={{ height: 1, background: C.line }} />
      {devices.length === 0 ? (
        <div style={{ fontSize: 12, color: C.textDim, lineHeight: 1.6 }}>
          No FFB devices found. Power on the wheel + install drivers, then click Rescan.
        </div>
      ) : devices.map((d) => {
        const active = status.activeIndex === d.index && status.deviceOpen;
        // Open but not producing force: the engine is re-arming it (something
        // else took the wheel). Saying CONNECTED here is what used to send the
        // driver hunting for a deselect/reselect.
        const lost = active && status.healthy === false;
        const dot = lost ? C.yellow : active ? C.green : C.textFaint;
        return (
          <button key={d.index} onClick={() => (active ? closeDevice() : openDevice(d.index))}
            style={{ display: "flex", alignItems: "center", gap: 9, textAlign: "left", padding: "9px 11px", borderRadius: 8, cursor: "pointer", fontFamily: FONT.ui,
              border: `1px solid ${active ? C.blue : C.borderInput}`, background: active ? C.elevated : C.inset, color: "#fff" }}>
            <span style={{ width: 8, height: 8, borderRadius: "50%", flex: "none", background: dot, boxShadow: active ? `0 0 8px ${dot}` : "none" }} />
            <span style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}</span>
            <span style={{ fontSize: 10, fontWeight: 700, color: lost ? C.yellow : active ? C.green : C.textDim }}>{lost ? "RECONNECTING" : active ? "CONNECTED" : "OPEN"}</span>
          </button>
        );
      })}
      {status.error ? <div style={{ fontSize: 11, color: C.red, lineHeight: 1.6 }}>{status.error}</div> : null}
      {(testError || ffb.commandError) && <div role="alert" style={{ fontSize: 11, color: C.red }}>
        {testError || ffb.commandError}
      </div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button title="Sends a constant force so you can confirm the wheel responds, independent of telemetry."
          {...holdTest("force")}
          style={{ ...miniBtn({ flex: 1, padding: "8px 10px", border: `1px solid ${C.blue}`, background: "#16243f", color: "#fff" }) }}>
          Test force (hold)
        </button>
        <button title="Vibrates the wheel at the Front Lockup Pitch frequency through the selected Rumble Renderer — confirms the rumble channel works on your base."
          {...holdTest("rumble")}
          style={{ ...miniBtn({ flex: 1, padding: "8px 10px" }) }}>
          Test rumble (hold)
        </button>
      </div>
      <div style={{ fontSize: 10, color: C.textDim, lineHeight: 1.6 }}>
        The game's UDP port is set in <span style={{ color: C.textMuted }}>Settings → Telemetry</span>. Set in-game FFB strength to 0%.
      </div>
      {/simucube|granite/i.test(status.deviceName || "") ? (
        <div style={{ fontSize: 10, color: C.textDim, lineHeight: 1.6, borderTop: `1px solid ${C.line}`, paddingTop: 8 }}>
          <span style={{ color: C.textMuted, fontWeight: 700 }}>Simucube 2:</span> run the base's Reconstruction Filter low (0–1) with this app's 200–360 Hz output.
          If grain remains, mute <span style={{ color: C.textMuted }}>Game Effects → Sine Wave</span> and <span style={{ color: C.textMuted }}>Damper</span> to isolate the app's
          rumble/damper, and use the Notch Filter for a single offending frequency.
        </div>
      ) : null}
    </div>
  );

  // ── Profile panel (used in the top controls band) ──
  const profilePanel = (
    <div style={panel}>
      <PanelTitle right={dirty ? "MODIFIED" : null} rightColor={C.yellow}>PROFILE</PanelTitle>
      <select value={activeProfile} onChange={(e) => loadProfile(e.target.value)}
        style={{ width: "100%", background: C.inset, border: `1px solid ${C.borderInput}`, borderRadius: 8, padding: "9px 11px", color: C.textBody, fontSize: 12, fontFamily: FONT.ui, outline: "none" }}>
        <option value="">(no profile)</option>
        {profileNames.map((nm) => <option key={nm} value={nm}>{nm}</option>)}
      </select>
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={saveActive} disabled={!activeProfile} title="Overwrite the active profile with the current sliders" style={miniBtn({ opacity: activeProfile ? 1 : 0.4, border: `1px solid ${C.blue}`, background: "#16243f", color: "#fff" })}>Save</button>
        <button onClick={() => deleteProfile(activeProfile)} disabled={!activeProfile} style={miniBtn({ opacity: activeProfile ? 1 : 0.4, color: C.red })}>Delete</button>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <input value={newProfile} onChange={(e) => setNewProfile(e.target.value)} placeholder="New profile name"
          onKeyDown={(e) => { if (e.key === "Enter" && newProfile.trim()) { saveProfileAs(newProfile); setNewProfile(""); } }}
          style={{ flex: 1, minWidth: 0, background: C.inset, border: `1px solid ${C.borderInput}`, borderRadius: 8, padding: "8px 11px", color: C.textBody, fontSize: 12, fontFamily: FONT.ui, outline: "none" }} />
        <button onClick={() => { if (newProfile.trim()) { saveProfileAs(newProfile); setNewProfile(""); } }} title="Save the current tuning as a new named profile" style={miniBtn()}>Save As</button>
      </div>
    </div>
  );

  return (
    <div style={{ flex: 1, minHeight: 0, background: C.bg, padding: "16px 24px 20px", display: "flex", flexDirection: "column", gap: 14, fontFamily: FONT.ui, color: C.textBody }}>

      {/* Top bar */}
      <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", flex: "none" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 13 }}>
          <div style={accentBar(C.blue)} />
          <div>
            <div style={{ fontSize: 21, fontWeight: 800, letterSpacing: 1, lineHeight: 1, color: "#fff" }}>FORCE FEEDBACK</div>
            <div style={{ fontSize: 11, letterSpacing: 2, color: C.textDim, textTransform: "uppercase", marginTop: 5 }}>Physics-driven wheel forces · F1 26</div>
          </div>
        </div>
        <div style={{ flex: 1 }} />
        <div style={{ display: "flex", alignItems: "center", gap: 9, background: C.surface, border: `1px solid ${C.line}`, borderRadius: 9, padding: "7px 13px" }}>
          <span style={{ fontSize: 11, color: C.textMid, fontWeight: 700, letterSpacing: 1 }}>FFB</span>
          <Toggle on={enabled} onClick={() => setEnabled(!enabled)} label="Force feedback enabled" />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, background: C.surface, border: `1px solid ${C.line}`, borderRadius: 9, padding: "7px 13px" }}>
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: stateColor, boxShadow: `0 0 8px ${stateColor}` }} />
          <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.5, color: stateColor }}>{stateLabel}</span>
        </div>
      </div>

      {!inTauri && (
        <div style={{ ...panel, borderColor: "#3a2d1d", color: C.yellow, fontSize: 12 }}>
          Force feedback needs the native app. Run <span style={{ fontFamily: FONT.mono }}>npm run tauri dev</span> (the browser preview can't drive a wheel).
        </div>
      )}

      {/* Scroll body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>

        {/* Two-column body: controls + live monitor (left) · parameters (right) */}
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "flex-start" }}>

          {/* LEFT: Wheel Device + Profile, then the live monitor */}
          <div style={{ display: "flex", flexDirection: "column", gap: 14, flex: "1 1 470px", minWidth: 400 }}>

            {devicePanel}
            {profilePanel}

            {/* Wheel torque */}
            <div style={panel}>
              <PanelTitle right={clipPct < 2 ? "CLIP  --" : `CLIP ${Math.round(clipPct)}%`} rightColor={clipColor}>WHEEL TORQUE</PanelTitle>
              <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
                <div style={{ textAlign: "center", minWidth: 96 }}>
                  <div style={{ fontFamily: FONT.mono, fontSize: 34, fontWeight: 800, lineHeight: 1, color: Math.abs(torque) > 0.98 ? C.red : C.blue }}>
                    {torque >= 0 ? "+" : "−"}{Math.abs(torque).toFixed(2)}
                  </div>
                  <div style={{ fontSize: 10, letterSpacing: 2, color: C.textMuted, marginTop: 4 }}>{torque >= 0 ? "RIGHT" : "LEFT"}</div>
                </div>
                <div style={{ flex: 1 }}><TorqueBar value={torque} /></div>
              </div>
            </div>

            {/* Output history scope */}
            <div style={panel}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={eyebrow}>OUTPUT HISTORY</span>
                <div style={{ display: "flex", gap: 4 }}>
                  {SCOPE_CHANNELS.map((ch) => (
                    <button key={ch} onClick={() => setScopeCh(ch)} style={miniBtn({
                      padding: "4px 9px", color: scopeCh === ch ? C.blue : C.textFaint,
                      border: `1px solid ${scopeCh === ch ? C.blue : "transparent"}`,
                      background: scopeCh === ch ? "rgba(54,113,198,.12)" : "transparent",
                    })}>{ch.toUpperCase()}</button>
                  ))}
                </div>
              </div>
              <Scope gauges={gauges} channel={scopeCh} />
            </div>

            {/* Live signals — arc gauges */}
            <div style={panel}>
              <PanelTitle>LIVE SIGNALS</PanelTitle>
              <div style={{ display: "flex", justifyContent: "space-around", flexWrap: "wrap", gap: 8 }}>
                {/* Classic's understeer index — the Aligning model doesn't use it. */}
                {!isAligning(settings) && <ArcGauge label="UNDERSTEER" value={g.understeer} color={C.red} />}
                <ArcGauge label="OVERSTEER" value={g.oversteer} color={C.yellow} />
                <ArcGauge label="FRONT SLIP" value={g.frontSlip} color={C.cyan} />
                <ArcGauge label="REAR SLIP" value={g.rearSlip} color={C.green} />
                {/* How much steering weight the front tyres' trail still gives:
                    100% gripping, falling to Weight at Full Slide as they let go. */}
                {isAligning(settings) && <ArcGauge label="TRAIL" value={g.trail} color={C.blue} />}
                <ArcGauge label="FRONT LIMIT" value={g.frontLimit} max={1.5} mark={1} color={limitColor(g.frontLimit || 0)}
                  hint={"How close the front tyres are to their peak grip: 100% = at it. Each tyre's slip angle against the angle its learned grip curve peaks at, weighted towards the loaded tyre. What Limit Cue and the tyre-limit scrub act on."} />
              </div>
            </div>

            {/* Telemetry grid + inputs */}
            <div style={panel}>
              <PanelTitle right={`${settings.ffbUpdateHz} Hz`}>TELEMETRY</PanelTitle>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "12px 10px" }}>
                <StatCell label="Speed" value={`${Math.round(g.speed || 0)} km/h`} color={C.green} />
                <StatCell label="Lat G" value={`${Math.abs(g.lateralG || 0).toFixed(1)} G`} color={C.green} />
                <StatCell label="Long G" value={`${(g.longitudinalG || 0).toFixed(1)} G`} color={C.green} />
                <StatCell label="Front" value={`${Math.round(g.frontForce || 0)} N`} color={C.green} />
                <StatCell label="Vert Load" value={`${Math.round(g.vertLoad || 0)} N`} color={C.green} />
                <StatCell label="Sideslip" value={`${(g.sideslipDeg || 0).toFixed(1)}°`} color={C.yellow} />
                <StatCell label="Friction" value={(g.friction || 0).toFixed(2)} color={C.cyan} />
                <StatCell label="Rumble" value={rumbleTxt} color={C.cyan} />
                <StatCell label="UDP Pkt" value={g.udpPackets || 0} color={C.textMuted} />
                <StatCell label="Physics" value={`${Math.round(g.motionHz || 0)} Hz`}
                  color={(g.motionHz || 0) > 0 && g.motionHz < 50 ? C.yellow : C.textMuted} />
                <StatCell label="Knot Clock"
                  value={g.gameClock == null ? "--" : g.gameClock ? "GAME" : "ARRIVAL"}
                  color={g.gameClock === false ? C.yellow : C.textMuted} />
                <StatCell label="Tick Late" value={(g.tickLateUs || 0) > 0 ? `${Math.round(g.tickLateUs)} µs` : "--"}
                  color={(g.tickMaxLateUs || 0) > 1500 ? C.yellow : C.textMuted} />
                <StatCell label="Session" value={sessionTypeName(g.sessionType || 0)} color={C.textMuted} />
                <StatCell label="Control" value={g.aiControl ? "AI" : "YOU"} color={g.aiControl ? C.yellow : C.green} />
                <StatCell label="Driver" value={`${DRIVER_STATUS[g.driverStatus] || "--"}${g.pitStatus ? " (pit)" : ""}`} color={C.textMuted} />
                <StatCell label="Slip F/R" value={`${(g.frontSlipRatio || 0) >= 0 ? "+" : ""}${(g.frontSlipRatio || 0).toFixed(2)} / ${(g.rearSlipRatio || 0) >= 0 ? "+" : ""}${(g.rearSlipRatio || 0).toFixed(2)}`} color={C.yellow} />
                <StatCell label="Surface F" value={surfaceText(g.surfaceFl, g.surfaceFr)}
                  color={isKerbOrOff(g.surfaceFl) || isKerbOrOff(g.surfaceFr) ? C.yellow : C.textMuted} />
                <StatCell label="ABS" value={g.abs == null ? "--" : g.abs ? "ON" : "OFF"} color={g.abs ? C.green : C.textMuted} />
                <StatCell label="Tyre Dmg F" value={g.tyreDamage ? `${g.tyreDamage[0]}% / ${g.tyreDamage[1]}%` : "--"}
                  color={g.tyreDamage && Math.max(...g.tyreDamage) >= 5 ? C.yellow : C.textMuted} />
              </div>
              <div style={{ height: 1, background: C.line, margin: "4px 0" }} />
              <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                <InputBar label="THR" value={g.throttle} color={C.green} />
                <InputBar label="BRK" value={g.brake} color={C.red} />
                <InputBar label="STR" value={g.steer} color={C.cyan} bipolar />
              </div>
              <div style={{ height: 1, background: C.line, margin: "4px 0" }} />
              <TraceExport exportTrace={exportTrace} />
            </div>
          </div>

          {/* RIGHT: FFB parameters */}
          <div style={{ display: "flex", flexDirection: "column", gap: 14, flex: "1 1 400px", minWidth: 340 }}>
            <EffectsPanel settings={settings} setSetting={setSetting} />
            <div style={panel}>
              <PanelTitle right={activeProfile || null} rightColor={C.blue}>FFB PARAMETERS</PanelTitle>
              {PARAM_GROUPS.map((grp) => (
                <div key={grp.title} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ marginTop: 6 }}>
                    <span style={{ ...eyebrow, color: C.blue, fontSize: 11 }}>{grp.title}</span>
                    <div style={{ height: 1, background: C.line, marginTop: 6 }} />
                  </div>
                  {grp.note ? <div style={{ fontSize: 10.5, color: C.textDim, lineHeight: 1.6 }}>{grp.note}</div> : null}
                  {grp.rows.filter((row) => !row.when || row.when(settings)).map((row, i) => {
                    if (row.kind === "text") {
                      const note = rowNote(row, settings, status);
                      return (
                        <div key={`text-${i}`} style={{ fontSize: 11, color: C.textBody, lineHeight: 1.6, background: C.inset, borderRadius: 8, padding: "7px 10px" }}>
                          {row.text}
                          {note ? <div style={{ fontSize: 10.5, color: C.yellow, marginTop: 3 }}>{note}</div> : null}
                        </div>
                      );
                    }
                    if (row.kind === "autoMaxForce") {
                      const peak = g.peakForce || 0;
                      return (
                        <div key="auto" title="Set Full-Scale Force to the peak cornering force seen this session, so the hardest corner just reaches 100%. Drive 2–3 clean laps first."
                          style={{ display: "flex", alignItems: "center", gap: 8, background: C.inset, borderRadius: 8, padding: "8px 10px" }}>
                          <span style={{ flex: 1, fontSize: 11, color: C.textMuted, fontFamily: FONT.mono }}>
                            Peak: {peak > 1 ? `${Math.round(peak)} N` : "--"}
                          </span>
                          <button onClick={() => setSetting("maxForceN", clamp(peak, 4000, 20000))} disabled={peak < 2000}
                            style={miniBtn({ opacity: peak < 2000 ? 0.4 : 1, padding: "5px 9px" })}>Auto-Set</button>
                          <button onClick={resetPeak} style={miniBtn({ padding: "5px 9px" })}>Reset</button>
                        </div>
                      );
                    }
                    if (row.kind === "latency") return <LatencyRow key="latency" settings={settings} gauges={g} />;
                    if (row.kind === "slideAngle") return <SlideAngleRow key="slide" settings={settings} gauges={g} onRelearn={relearnSlideAngle} />;
                    const note = rowNote(row, settings, status);
                    const readout = row.readout ? row.readout(settings, g) : null;
                    const param = <ParamRow key={row.k || i} row={row} settings={settings} setSetting={setSetting} />;
                    if (!note && !readout) return param;
                    return (
                      <div key={row.k || i} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        {param}
                        {readout ? <div style={{ fontSize: 10.5, color: C.textDim, fontFamily: FONT.mono, lineHeight: 1.5 }}>{readout}</div> : null}
                        {note ? <div style={{ fontSize: 10.5, color: C.yellow, lineHeight: 1.5 }}>{note}</div> : null}
                      </div>
                    );
                  })}
                  {/* Shown while every switch in the EFFECTS group of the same name is
                      off, under the rows, so a group with rows that are always there
                      (Steering Column's Braking Weight) still says what else it holds. */}
                  {grp.emptyNote && !EFFECT_TOGGLES.find((t) => t.title === grp.title)?.items.some((i) => isOn(settings, i.k))
                    ? <div style={{ fontSize: 10.5, color: C.textFaint, lineHeight: 1.6 }}>{grp.emptyNote}</div> : null}
                </div>
              ))}
              <button onClick={resetSettings} style={miniBtn({ marginTop: 6 })}>Reset all to defaults</button>
            </div>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div style={{ flex: "none", borderTop: `1px solid ${C.line}`, paddingTop: 10, fontSize: 10.5, color: C.textDim, fontFamily: FONT.mono }}>
        In-game: Telemetry ON · UDP format 2026 · 60 Hz · Your Telemetry = Unrestricted · in-game FFB strength 0%
      </div>
    </div>
  );
}
