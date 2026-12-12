// ─── COACH LOG (structured per-channel analysis) ────────────────────────────
// The structured view for the Coach Log screen. It groups the user-vs-reference
// deltas into per-channel insights (Braking / Throttle / ERS / Line / Gear) and a
// "potential gain" per channel. Setup directions used to sit here too; they were
// rule-of-thumb guesses that couldn't see the actual car balance, so they were
// dropped in favour of the pace-by-session/compound read (lib/lapBuckets.js).
//
// The potential gain is REAL seconds, attributed by the shared physical time model
// in lapAnalysis.js (the segment-by-segment 1/v time delta), NOT a unit-mixed
// weight — so a 0.20s braking loss and a 0.08s line loss are directly comparable.
// When both lap times are known the per-channel seconds are scaled to reconcile
// with the measured lap-time delta; otherwise the modeled estimate is shown and
// flagged as such (`estimated`). Deterministic — works with no LLM; the screen can
// still overlay an LLM next-lap focus and debrief when available.

import { analyzeLap, rankFindings, reconcile } from "./lapAnalysis.js";
import { clamp } from "../format.js";

// GRIP's pink is the Front grip trace's colour in TelemetryStudio too, so the
// card and the trace it points at read as one channel.
const C = { line: "#2ED573", gear: "#b45bff", brake: "#ff4d5e", ers: "#34c8ff", throttle: "#ffffff", grip: "#ff6ad5" };
const META = {
  LINE:     { abbr: "LN", color: C.line },
  GEAR:     { abbr: "GR", color: C.gear },
  BRAKING:  { abbr: "BR", color: C.brake },
  ERS:      { abbr: "ER", color: C.ers },
  THROTTLE: { abbr: "TH", color: C.throttle },
  GRIP:     { abbr: "GP", color: C.grip },
};
// Display order on the screen. GRIP only joins it for a lap that recorded the
// front-limit channel (analysis.hasGrip) — every other lap, which is every lap
// recorded before the channel, on Android or in demo mode, shows the same five
// cards it always did rather than a sixth that could only ever say "no data".
const ORDER = ["LINE", "GEAR", "BRAKING", "ERS", "THROTTLE"];
const ORDER_WITH_GRIP = [...ORDER, "GRIP"];

// opts.analysis: a precomputed analyzeLap() result for the same inputs (see
// lapEvidence.js) — saves the second identical analysis.
export function buildCoachLog(userLap, refSamples, refLapTime, opts = {}) {
  const a = opts.analysis ?? analyzeLap(userLap?.samples, refSamples, opts);
  if (!a) return null;

  // Real time on the table: the measured lap-time delta scaled across channels, or
  // the modeled segment-loss estimate when a lap time is missing.
  const { totalLost, scale, estimated } = reconcile(a, userLap?.lapTime, refLapTime);

  const channels = (a.hasGrip ? ORDER_WITH_GRIP : ORDER).map((name) => {
    const insights = a.findings[name];
    const secs = a.channelTime[name] * scale;
    const share = a.modeledTotalLost > 0 ? a.channelTime[name] / a.modeledTotalLost : 0;
    // "Signal" = how much evidence backs this channel (count of callouts + its
    // share of the lost time). NOT an AI/model figure — a deterministic strength.
    const signal = (insights.length || secs > 0.005)
      ? Math.round(clamp(40 + insights.length * 12 + share * 45, 0, 95)) : 0;
    return {
      name, abbr: META[name].abbr, color: META[name].color,
      potential: secs > 0.005 ? `−${secs.toFixed(2)}s` : "—",
      signal: signal > 0 ? `${signal}%` : "—",
      insights: insights.map((i) => ({
        // `d` (metres into the lap) lets the screen jump to the spot in Analytics.
        zone: i.zone, delta: i.delta, text: i.text, d: i.d,
        time: i.timeLost * scale >= 0.005 ? `−${(i.timeLost * scale).toFixed(2)}s` : null,
      })),
    };
  });

  const top = rankFindings(a)[0];
  const nextLapFocus = top
    ? `${top.zone}: ${top.text}`
    : "Very closely matched to the reference — focus on consistency and the last few km/h.";

  return {
    channels,
    nextLapFocus,
    nextLapFocusD: top ? top.d : null,
    lapLen: a.lapLen,
    estimated,
    totalGain: `${estimated ? "~" : ""}−${totalLost.toFixed(2)}s`,
    lapsAnalysed: opts.lapsAnalysed ?? 1,
  };
}

