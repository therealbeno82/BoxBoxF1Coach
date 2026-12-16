import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from "react";
import Shell from "./components/Shell.jsx";
import ErrorBoundary, { CrashPanel } from "./components/ErrorBoundary.jsx";
import { LIVERY_COLORS } from "./lib/ui/tokens.js";
import { applySkin, isSkin, DEFAULT_SKIN } from "./lib/ui/skins.js";
import { exportLapToFile, exportSessionToFile, parseSessionLaps, saveBlob, readPickedText } from "./lib/lapExport.js";
import * as lapStore from "./lib/lapStore.js";
import { exportProfile as exportProfileFile, importProfile as importProfileData } from "./lib/profileBackup.js";
import { buildLapEvidence } from "./lib/lapEvidence.js";
import { buildTrends } from "./lib/lapHistory.js";
import { buildCoachingSet, lapBucket, buildPaceBuckets, buildPaceBlock } from "./lib/lapBuckets.js";
import { makeTrackLabeler } from "./lib/trackLabels.js";
import { getTrack, sameTrack } from "./lib/trackData.js";
import { cornerLabel } from "./lib/cornerData.js";
import { useTrackCorners } from "./hooks/useTrackCorners.js";
import {
  synthesize, loadKokoro, isKokoroLoaded, DEFAULT_KOKORO_VOICE, HAS_KOKORO,
  HAS_NATIVE_TTS, isNativeTtsReady, loadNativeTts, speakNative, stopNative,
} from "./lib/tts/index.js";
import { buildCoachLog } from "./lib/coach/coachLog.js";
import { analyzeLap } from "./lib/coach/lapAnalysis.js";
import { deriveZonesFromTrace } from "./lib/coach/zones.js";
import { matchReference, profileLabel } from "./lib/coach/refMatch.js";
import { buildDebriefPrompt } from "./lib/coach/prompts.js";
import { DEBRIEF_SCHEMA, validateTip, repairTip, cleanSummary } from "./lib/coach/schema.js";
import { collectAllowedNumbers, enforceGrounding } from "./lib/coach/guardrails.js";
import { createProvider } from "./lib/coach/provider.js";
import { PARAMS, ERS_MODES, DEFAULT_OPENROUTER_MODEL } from "./lib/coach/config.js";
import { formatLapTime, sessionTypeName, speakable, clamp } from "./lib/format.js";
import { isRankable, isDemoLap, visibleSessionLaps } from "./lib/driverStats.js";
import { parseTrace } from "./lib/imports.js";
import { useLapRecorder } from "./hooks/useLapRecorder.js";
import LapSaveNotice from "./components/LapSaveNotice.jsx";
import { fetchTrace, submitLap } from "./lib/leaderboard/api.js";
import { traceToReference } from "./lib/leaderboard/payload.js";
import { eligibility } from "./lib/leaderboard/eligibility.js";
import { boardIdForLap } from "./lib/leaderboard/boardKey.js";
import { LS_ENABLED } from "./lib/leaderboard/config.js";
import { inTauri, isAndroid } from "./lib/env.js";
import { useLlmHealth } from "./hooks/useLlmHealth.js";
import { useUpdateCheck } from "./hooks/useUpdateCheck.js";
import { useAndroidDevice } from "./hooks/useAndroidDevice.js";
import { useAndroidBack } from "./hooks/useAndroidBack.js";
import { useTelemetry } from "./hooks/useTelemetry.js";
import { usePersistentState, readBool01, writeBool01 } from "./hooks/usePersistentState.js";
import { setPlayhead } from "./lib/playheadStore.js";
import {
  publishTelemetry, subscribeTelemetry, getTelemetry,
  useLiveTelemetry, useTelemetryIdentity,
} from "./lib/telemetryStore.js";
import { useFfbEngine, pushBrakeMarks } from "./hooks/useFfbEngine.js";
import { invoke } from "@tauri-apps/api/core";

// Guard the `invoke` calls so `npm run dev` in a browser doesn't throw.
const coreInvoke = (cmd, args) => { if (inTauri) invoke(cmd, args).catch(() => {}); };

// ─── SCREENS, SPLIT OUT OF THE ENTRY CHUNK ────────────────────────────────────
// Six screens, five overlays and the two Analytics panels are roughly 5,000 lines
// a given session may never open, and as static imports every launch parsed all of
// it before the first screen could paint. This is the same argument that already
// keeps three.js and the track geometry behind dynamic imports; it just applies
// several times over to the screens.
//
// `splitOut` registers each loader as it declares the component, so the warm-up
// below can pull the chunks in on idle from ONE list that cannot drift out of step
// with what is actually lazy. The import specifiers stay static string literals,
// which is what Rollup needs to see to make a chunk of each.
const chunkLoaders = [];
const splitOut = (load) => { chunkLoaders.push(load); return lazy(load); };

const DashboardScreen   = splitOut(() => import("./components/screens/DashboardScreen.jsx"));
const LiveScreen        = splitOut(() => import("./components/screens/LiveScreen.jsx"));
const AnalyticsScreen   = splitOut(() => import("./components/screens/AnalyticsScreen.jsx"));
const SettingsScreen    = splitOut(() => import("./components/screens/SettingsScreen.jsx"));
const CoachLogScreen    = splitOut(() => import("./components/screens/CoachLogScreen.jsx"));
const LeaderboardScreen = splitOut(() => import("./components/screens/LeaderboardScreen.jsx"));
// The Analytics Overview's trace stack and its top-down driving-lines panel. The
// latter owns the shared playback clock that also drives the TelemetryStudio trace
// cursor. The playhead itself lives in lib/playheadStore.js, NOT here: it moves
// every frame during playback, and as hub state it re-rendered the whole app to
// do it. `anaPlaying` (play/pause) is still hub state — it isn't per-frame.
const TelemetryStudio   = splitOut(() => import("./components/TelemetryStudio.jsx"));
const DrivingLinesView  = splitOut(() => import("./components/DrivingLinesView.jsx"));
const PublishPrompt     = splitOut(() => import("./components/PublishPrompt.jsx"));
const PublishLapModal   = splitOut(() => import("./components/modals/PublishLapModal.jsx"));
const SwitchDriverModal = splitOut(() => import("./components/modals/SwitchDriverModal.jsx"));
const CarSetupModal     = splitOut(() => import("./components/modals/CarSetupModal.jsx"));
// Desktop only. Written as a folded ternary rather than registered and then never
// used, so on Android `splitOut` is in the untaken branch: the import() becomes
// unreachable and the whole screen drops out of that bundle instead of shipping as
// a chunk nothing can ever fetch.
const FfbScreen = isAndroid ? null : splitOut(() => import("./components/screens/FfbScreen.jsx"));

// Fallback for a screen whose chunk has not arrived yet. Shell's body is a flex
// column, so this holds the body open at full height and leaves the header, nav
// and background exactly where they are — a tab switch shows an empty panel for a
// frame or two at worst, never a jump or a flash of a different colour. In
// practice the warm-up below means it is rarely seen at all.
const ScreenFallback = () => <div style={{ flex: 1 }} />;

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
// Trace panels on by default (ids match TelemetryStudio's PANELS). A saved
// selection is merged OVER these, so a panel added later starts visible.
const TRACE_DEFAULTS = Object.freeze({ delta: true, inputs: true, speed: true, steer: true, gear: true, ers: true, tyres: true });
const ERS_COLORS    = { 0: "#444", 1: "#888", 2: "#e040fb", 3: "#2979ff" };

// How many recent comparable same-track laps the coach reasons over. Scopes every
// coaching input (evidence, structured log, trends, corner profiles) to the current
// form on THIS circuit rather than the driver's entire back-catalogue across all
// tracks — and, within that, to the current lap's BUCKET (see lib/lapBuckets.js):
// qualifying laps and race laps on each compound are never pooled, because the
// seconds between them swamped every cross-lap average and produced erratic advice.
const COACH_LAP_WINDOW = 20;

// Colour per call/zone type. ERS zones colour by their ERS mode (see zoneFill).
const ZONE_COLORS = { brake:"#ff5252", lico:"#ffab00", lift:"#ffd54f", ers:"#2979ff" };
const zoneFill = (z) => z?.type === "ers" ? (ERS_COLORS[z.ersMode] || "#2979ff") : (ZONE_COLORS[z?.type] || "#1e1e1e");
// Granular per-category key for the LIVE screen's legend chips. Each chip maps to
// exactly one key: ERS zones split by mode (Medium/Hotlap/Boost) and partial "lift"
// stays distinct from "lico". One key drives BOTH the map colour and that category's
// voice cue. "normal" = un-cued/neutral track.
// ERS modes 1-3 (Medium/Hotlap/Boost) each get their own chip; the ERS-OFF "None"
// markers (ersMode 0, which speak "None") share the "normal"/None chip — there is no
// ers0 chip, so without this they'd be gated by a key that never exists in liveCues
// and the None cue would never fire.
const legendKeyFor = (z) => z?.type === "ers" ? (z.ersMode >= 1 ? `ers${z.ersMode}` : "normal") : (z?.type || "normal");
const ZONE_OFF_COLOR = "#222"; // neutral colour for a filtered-out zone segment

// LIVE screen legend: [swatch colour, label, GRANULAR key (legendKeyFor)]. Each chip
// is an independent on/off toggle controlling both the map colour AND that category's
// voice cue. "normal" (None) toggles whether un-cued track segments are drawn AND
// gates the ERS-off "None" cue (ersMode 0 maps to this key — see legendKeyFor).
const LIVE_LEGEND = [
  ["#ff5252", "Brake",  "brake"],
  ["#ffab00", "LiCo",   "lico"],
  ["#ffd54f", "Lift",   "lift"],
  // "Med", not "Medium": the seven chips have to fit one line on a phone, and this
  // was the longest label carrying the least information. Shared with the PNG
  // export's legend (exportTrackMapPng), so both stay in step.
  ["#888888", "Med",    "ers1"],  // 6-digit so the chip's `color + "66"` alpha border is valid
  ["#e040fb", "Hotlap", "ers2"],
  ["#2979ff", "Boost",  "ers3"],
  ["#6b7280", "None",   "normal"], // visible neutral grey (was near-black #1e1e1e)
];


// ─── HELPERS ─────────────────────────────────────────────────────────────────

function getThrottleColor(p) {
  if (p < 1)  return "#666";
  if (p < 5)  return "#90caf9";
  if (p < 10) return "#2979ff";
  if (p < 50) return "#00e676";
  if (p < 90) return "#ffea00";
  if (p < 99) return "#ff9100";
  return "#ff1744";
}

// MoTeC-style time readout (3 dp) — delegates to the shared lap-time formatter.
const fmtTime = (s) => formatLapTime(s, 3);

// ─── AUDIO ENGINE ─────────────────────────────────────────────────────────────
// Speech priority: real-time corner calls must never be talked over by the
// AI's between-lap tip. urgent (brake/lift/coast) > normal (ERS) > low (AI).
const SPEAK_PRIO = { low: 1, normal: 2, urgent: 3 };

// Call lead: how far AHEAD of the reference's own mark every cue goes out, in
// SECONDS of track at the current speed (see the real-time call engine). It is the
// FIRST MOMENT OF SOUND that gets placed, so 0 puts the leading edge of the beep —
// the "br" of "Brake" — exactly on the reference's mark, and winding it up buys the
// driver room to hear the whole word and then act. Which of those a driver wants is
// personal, so this is a slider under the Live map's legend, not a constant: the
// only thing fixed here is the range it may take.
const CALL_LEAD = { min: 0, max: 1.5, step: 0.05, default: 0.7 };
const LS_CALL_LEAD = "f1coach.callLead";

// Three interchangeable speech engines behind one `speak()` API + priority arbiter:
//   • "browser" — Web Speech API (instant, but robotic / OS-dependent voices)
//   • "kokoro"  — neural Kokoro model run locally (natural, but must SYNTHESISE
//                 audio first). To keep on-the-mark corner calls instant we
//                 pre-synthesise the known call phrases (see `prewarm`) and cache
//                 the decoded AudioBuffers; only novel text (AI debrief tips) is
//                 synthesised on demand.
//   • native    — Android's own TextToSpeech, through the f1android plugin. It is
//                 the ONLY engine in that build (Kokoro is stripped from the
//                 bundle, and the System WebView's speechSynthesis may exist and
//                 never make a sound), so it is chosen by availability rather than
//                 by preference and takes priority over both branches below.
// All three settle the same way — one `onDone` per phrase — which is what keeps
// the arbiter's queue engine-agnostic.
function useAudio(voicePrefs = {}) {
  const lastCue  = useRef({ text:"", time:0 });
  // Single-voice arbiter: `current` is the item being spoken, `queue` holds at
  // most one pending lower-priority item so nothing overlaps. `source` is the
  // live Kokoro AudioBufferSourceNode (so a preempt can stop it).
  const stateRef      = useRef({ current: null, queue: null, source: null, watchdog: 0 });
  // Keep a ref so the memoized callbacks always read the latest preference.
  const voicePrefsRef = useRef(voicePrefs);
  voicePrefsRef.current = voicePrefs;

  // Kokoro engine state surfaced to the UI (download progress / readiness).
  const [kokoroStatus,   setKokoroStatus]   = useState(isKokoroLoaded() ? "ready" : "idle");
  const [kokoroProgress, setKokoroProgress] = useState(isKokoroLoaded() ? 100 : 0);
  // Platform-engine state, for the Android voice panel. `error` is a recoverable
  // condition ("no English voice data installed"), not a crash — the driver fixes
  // it in Android's own TTS settings, so it has to be shown rather than swallowed.
  const [nativeTts, setNativeTts] = useState({ ready: isNativeTtsReady(), error: null, voices: [] });
  // Decoded-AudioBuffer cache, keyed by `${voice}|${speed}|${text}`.
  const bufCache = useRef(new Map());

  // One shared AudioContext for Kokoro playback + beeps (browsers cap the count).
  const ctxRef = useRef(null);
  const audioCtx = () => {
    if (!ctxRef.current) {
      try { ctxRef.current = new (window.AudioContext || window.webkitAudioContext)(); } catch {}
    }
    const c = ctxRef.current;
    if (c && c.state === "suspended") c.resume().catch(() => {});
    return c;
  };

  const pickVoice = () => {
    // The Android System WebView may not implement the Web Speech API at all —
    // return null rather than throwing, so callers fall through to silence
    // instead of taking the render down.
    if (typeof window === "undefined" || !window.speechSynthesis) return null;
    const voices = window.speechSynthesis.getVoices();
    const prefs  = voicePrefsRef.current;
    if (prefs.voiceName) {
      const preferred = voices.find(v => v.name === prefs.voiceName);
      if (preferred) return preferred;
    }
    return voices.find(v => v.lang==="en-GB") || voices.find(v => v.lang.startsWith("en")) || null;
  };

  // Get a ready-to-play AudioBuffer for `text` in the current Kokoro voice/speed,
  // synthesising (and caching) on a miss.
  const getBuffer = useCallback(async (text) => {
    const prefs = voicePrefsRef.current;
    const voice = prefs.kokoroVoice || DEFAULT_KOKORO_VOICE;
    const speed = prefs.rate ?? 1.0;
    const key = `${voice}|${speed}|${text}`;
    const hit = bufCache.current.get(key);
    if (hit) {
      // Touch (re-insert at the end) so repeatedly-played corner calls stay warm
      // while one-shot AI debrief tips age out under the LRU cap below.
      bufCache.current.delete(key);
      bufCache.current.set(key, hit);
      return hit;
    }
    const { audio, sampleRate } = await synthesize(speakable(text), voice, speed);
    const ctx = audioCtx();
    const buf = ctx.createBuffer(1, audio.length, sampleRate);
    buf.copyToChannel(audio, 0);
    bufCache.current.set(key, buf);
    // Bound memory: evict the least-recently-used entries. Novel text (debrief tips)
    // is each unique, so without a cap the decoded-buffer cache grows unbounded.
    const CACHE_CAP = 64;
    while (bufCache.current.size > CACHE_CAP) {
      bufCache.current.delete(bufCache.current.keys().next().value);
    }
    return buf;
  }, []);

  const play = useCallback((item) => {
    const prefs = voicePrefsRef.current;
    stateRef.current.current = item;

    // Every engine path arms a watchdog, so a phrase that never reports back can
    // only ever hold the slot for a bounded time. Each engine has its own way of
    // going silent — Chrome's Web Speech dropping onend, a Kokoro synth that never
    // answers, a platform TTS call that never resolves — and before this only the
    // first one was covered: the other two parked the arbiter's slot for the rest
    // of the session, and every later same-priority call was queued and replaced
    // behind a phrase that would never finish. `arm` replaces any earlier timer,
    // so a path can re-arm once it knows the real duration.
    const arm = (ms) => {
      if (stateRef.current.watchdog) clearTimeout(stateRef.current.watchdog);
      stateRef.current.watchdog = setTimeout(() => {
        stateRef.current.watchdog = 0;
        if (stateRef.current.current === item) onDone();
      }, ms);
    };
    // Generous spoken-length estimate at the rate the phrase is actually said
    // at — dividing by the rate is what keeps a slow voice from being cut off
    // mid-sentence by its own watchdog.
    const spokenMs = (rate) =>
      Math.min(30000, ((item.text.length / 12) * 1000) / (rate > 0 ? rate : 1) + 2500);

    // Finish handler: clear the slot and advance the one pending item (unless stale).
    const onDone = () => {
      if (stateRef.current.current !== item) return; // already preempted
      if (stateRef.current.watchdog) {
        clearTimeout(stateRef.current.watchdog);
        stateRef.current.watchdog = 0;
      }
      stateRef.current.current = null;
      stateRef.current.source  = null;
      const next = stateRef.current.queue;
      stateRef.current.queue = null;
      if (next && Date.now() - next.time < 4000) play(next);
    };

    // ── Native path (Android): the platform engine owns its own audio session,
    // so this sidesteps Web Audio and its user-gesture requirement entirely.
    // Availability wins over preference — there is no second engine there. ──
    if (HAS_NATIVE_TTS && isNativeTtsReady()) {
      speakNative(speakable(item.text), {
        rate:  prefs.rate ?? 1.1,
        pitch: item.prio >= SPEAK_PRIO.urgent ? 1.15 : 1.0,
        voice: prefs.nativeVoice || null,
        // Preempt: the arbiter has already decided this phrase is the one that
        // matters, and anything still sounding is by definition lower priority.
        flush: true,
      }).then(onDone, onDone);
      arm(spokenMs(prefs.rate ?? 1.1) + 5000);
      return;
    }

    // ── Kokoro path: synth (or cache hit) → play through Web Audio ──
    if (prefs.engine === "kokoro" && isKokoroLoaded()) {
      // Synthesis budget first (kokoroTTS times the worker out at 20 s itself);
      // once the clip exists its real length is known, so re-arm on that.
      arm(25000);
      getBuffer(item.text).then(buf => {
        if (stateRef.current.current !== item) return; // preempted while synthesising
        const ctx = audioCtx();
        if (!ctx) { onDone(); return; }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.onended = onDone;
        stateRef.current.source = src;
        arm(buf.duration * 1000 + 2000);
        try { src.start(); } catch { onDone(); }
      }).catch(() => onDone());
      return;
    }
    // Kokoro chosen but not loaded — either still loading, or its worker crashed
    // and was reset (lib/kokoroTTS.js). This phrase goes out on the browser voice;
    // starting the reload here brings later ones back to Kokoro. loadKokoro()
    // shares one in-flight promise, so repeated calls cost nothing.
    if (HAS_KOKORO && prefs.engine === "kokoro") loadKokoro().catch(() => {});

    // ── Browser path: Web Speech utterance ──
    if (!window.speechSynthesis) { onDone(); return; }
    const u = new SpeechSynthesisUtterance(speakable(item.text));
    u.rate = prefs.rate ?? 1.1; u.pitch = item.prio >= SPEAK_PRIO.urgent ? 1.25 : 1.0; u.volume = 1;
    const v = pickVoice(); if (v) u.voice = v;
    u.onend = u.onerror = onDone;
    window.speechSynthesis.speak(u);
    // Chrome is known to occasionally never fire onend/onerror. At rate 0.5 a
    // 150-character tip really takes ~27 s, which is why the estimate divides by
    // the rate (see spokenMs) — firing early releases the slot MID-SENTENCE and
    // play() then starts the queued phrase over the top. The handle is kept so
    // the normal onend path cancels it (see onDone) rather than leaving a timer
    // to fire into a torn-down tree.
    arm(spokenMs(u.rate));
  }, [getBuffer]);

  // Stop whatever is currently speaking, on any engine.
  const stopCurrent = () => {
    // Nothing is speaking after this, so the Web Speech watchdog has no phrase
    // left to rescue — drop it rather than leaving a timer to wake up later.
    if (stateRef.current.watchdog) {
      clearTimeout(stateRef.current.watchdog);
      stateRef.current.watchdog = 0;
    }
    if (HAS_NATIVE_TTS) stopNative();
    try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch {}
    const s = stateRef.current.source;
    if (s) { try { s.onended = null; s.stop(); } catch {} stateRef.current.source = null; }
  };

  const speak = useCallback((text, priority="normal") => {
    if (!text) return;
    const now  = Date.now();
    const prio = SPEAK_PRIO[priority] || SPEAK_PRIO.normal;
    const gap  = prio >= SPEAK_PRIO.urgent ? 2000 : 4000;
    if (lastCue.current.text === text && now - lastCue.current.time < gap) return;
    lastCue.current = { text, time: now };

    const item = { text, prio, time: now };
    const st = stateRef.current;
    if (!st.current) { play(item); return; }
    if (prio > st.current.prio) {
      // Higher-priority call wins immediately. Detach the current item first so
      // its stop-triggered onended won't advance the queue, then speak now.
      st.current = null;
      stopCurrent();
      play(item);
      return;
    }
    // Equal/lower priority → hold one pending item. A fresher call at the same
    // priority should replace an older queued one, not be dropped for it.
    if (!st.queue || prio >= st.queue.prio) st.queue = item;
  }, [play]);

  // Load (download + init) the Kokoro model, surfacing progress to the UI.
  const loadKokoroEngine = useCallback(async () => {
    if (isKokoroLoaded()) { setKokoroStatus("ready"); setKokoroProgress(100); return; }
    setKokoroStatus("loading");
    try {
      await loadKokoro((p) => {
        if (p && typeof p.progress === "number") setKokoroProgress(p.progress);
      });
      setKokoroStatus("ready"); setKokoroProgress(100);
    } catch (e) {
      console.error("Kokoro load failed:", e);
      setKokoroStatus("error");
    }
  }, []);

  // Silence everything on teardown. Without this the Web Speech watchdog can
  // outlive the tree, and its onDone would call play() on the queued item —
  // speaking into a component that no longer exists.
  useEffect(() => () => {
    if (stateRef.current.watchdog) clearTimeout(stateRef.current.watchdog);
    stateRef.current.watchdog = 0;
    stateRef.current.current = null;
    stateRef.current.queue = null;
    if (HAS_NATIVE_TTS) { try { stopNative(); } catch { /* engine already gone */ } }
    try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch { /* no engine */ }
  }, []);

  // Honor the persisted engine choice on every launch. The model itself lives in a
  // module-level var that resets each session, so a restart must re-load it (fast +
  // offline once the weights are cached) — otherwise speak() falls back to the browser
  // voice until the user manually hits Test. Also fires when the user switches to Kokoro.
  useEffect(() => {
    // HAS_KOKORO guards a persisted preference outliving its build: a profile
    // carried over from desktop still says "kokoro", and on Android that import
    // rejects by design. Without this the voice panel would show a download error
    // for a model the build never intended to have.
    if (HAS_KOKORO && voicePrefs.engine === "kokoro" && !isKokoroLoaded()) {
      loadKokoroEngine();
    }
  }, [voicePrefs.engine, loadKokoroEngine]);

  // Bring up the platform engine once per session and read its voice list. It
  // initialises asynchronously on Android's side, so this is a wait, not a
  // download — nothing to surface as progress.
  useEffect(() => {
    if (!HAS_NATIVE_TTS) return;
    let live = true;
    loadNativeTts().then(st => { if (live) setNativeTts(st); });
    return () => { live = false; };
  }, []);

  // Web Audio needs a real user gesture before it will make a sound, and on
  // Android the AudioContext created inside an effect starts suspended and stays
  // that way. Speech is unaffected there (the platform engine has its own audio
  // session), but `beep()` shares this context — so unlock it on the first touch
  // anywhere, once.
  useEffect(() => {
    const unlock = () => { audioCtx(); };
    document.addEventListener("pointerdown", unlock, { once: true, capture: true });
    return () => document.removeEventListener("pointerdown", unlock, { capture: true });
  }, []);

  // Pre-synthesise (and cache) a set of phrases so they play instantly later.
  // Sequential to avoid hammering the model. No-op unless Kokoro is the engine.
  const prewarm = useCallback(async (phrases) => {
    if (voicePrefsRef.current.engine !== "kokoro" || !isKokoroLoaded()) return;
    for (const text of phrases) {
      if (!text) continue;
      try { await getBuffer(text); } catch {}
    }
  }, [getBuffer]);

  // Speak a phrase immediately for the Setup "Test voice" button — bypasses the
  // arbiter and works on whichever engine is selected.
  const preview = useCallback(async (text) => {
    const prefs = voicePrefsRef.current;
    // Preempt whatever is speaking, mirroring the native path's flush — otherwise
    // hitting Test mid-call plays two voices at once. Detach the arbiter's slot
    // FIRST: stopCurrent resolves the preempted item's onDone, which would
    // otherwise see itself as current and play the queued corner call over the
    // preview. The priority-preempt path above does the same before stopping.
    stateRef.current.current = null;
    stopCurrent();
    if (HAS_NATIVE_TTS && isNativeTtsReady()) {
      // Same preempt as a real call, so hitting Test twice replaces rather than
      // queues — that is what the button appears to promise.
      speakNative(speakable(text), { rate: prefs.rate ?? 1.1, voice: prefs.nativeVoice || null, flush: true });
      return;
    }
    if (prefs.engine === "kokoro") {
      if (!isKokoroLoaded()) await loadKokoroEngine();
      try {
        const buf = await getBuffer(text);
        const ctx = audioCtx();
        const src = ctx.createBufferSource();
        src.buffer = buf; src.connect(ctx.destination); src.start();
      } catch (e) { console.warn("Kokoro preview failed:", e); }
      return;
    }
    if (!window.speechSynthesis) return;
    const u = new SpeechSynthesisUtterance(speakable(text));
    u.rate = prefs.rate ?? 1.1;
    const v = pickVoice(); if (v) u.voice = v;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
  }, [getBuffer, loadKokoroEngine]);

  const beep = useCallback((freq=880, dur=0.12, type="sine") => {
    try {
      const ctx = audioCtx();
      if (!ctx) return;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.type=type; o.frequency.value=freq;
      g.gain.setValueAtTime(0.25, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime+dur);
      o.start(); o.stop(ctx.currentTime+dur);
    } catch {}
  }, []);

  return {
    speak, beep, preview,
    kokoro: { status: kokoroStatus, progress: kokoroProgress, load: loadKokoroEngine, prewarm },
    native: nativeTts,
  };
}

// ─── LLM ENGINE ───────────────────────────────────────────────────────────────
// The fallback when a failure carries no better description (a network error,
// say). Provider errors name their own cause — see describeOpenRouterError.
function providerErr() {
  return "⚠ Couldn't reach OpenRouter — check your connection.";
}

// The between-lap debrief is the ONLY LLM call the app makes. There used to be a
// second one — an on-track one-shot tip grounded in the live telemetry point vs the
// reference sample — but its only entry point was the Race Engineer chat panel (since removed), so
// it was orphaned when that was removed. The deterministic rule engine owns
// everything that happens mid-corner; the LLM only ever speaks between laps.
function useLLM(llmConfig) {
  const [lastAdvice, setLastAdvice] = useState(null);
  // A debrief is in flight — the Coach Log's "Ask the coach" button reads this so
  // reviewing an older lap can't queue three calls with three clicks.
  const [asking, setAsking] = useState(false);
  const abortRef = useRef(null);

  // Between-lap debrief: one improvement tip grounded ONLY in the completed-lap
  // vs reference evidence (the instantaneous point at the line is irrelevant).
  // Pipeline: prompt → provider (JSON) → validate/repair → strip ungrounded figures.
  const askLap = useCallback(async (evidence, refMeta, context = {}) => {
    if (!evidence) return null;
    if (abortRef.current) abortRef.current.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setAsking(true);

    try {
      const { pace, bucket, trends, lapId } = context;
      const provider = createProvider(llmConfig);
      const { text, json } = await provider.complete({
        prompt: buildDebriefPrompt({ evidence, refMeta, pace, bucket, trends }),
        params: PARAMS.debrief,
        schema: DEBRIEF_SCHEMA,
        signal: ctrl.signal,
      });
      let result = validateTip(json);
      if (!result.ok) result = repairTip(text);     // weak model returned non-JSON
      if (!result.ok) {
        // Say so rather than just stopping the spinner — a driver who pressed
        // "Ask the coach" otherwise can't tell a refusal from a hang.
        setLastAdvice({ text: "⚠ The coach's reply couldn't be read — try asking again.",
          time: Date.now(), error: true, lapId: context.lapId ?? null });
        return null;
      }
      // The pace and trend blocks are grounding material too — every figure the
      // model was shown must stay quotable, or enforceGrounding strips the very
      // numbers that make a "you keep doing this" line land.
      const allowed = collectAllowedNumbers({ evidence: [evidence, pace, trends].filter(Boolean).join("\n") });
      const { text: grounded } = enforceGrounding(result.tip.tip, allowed);
      // The multi-sentence summary gets the same clean + grounding pass.
      let summary;
      if (json && typeof json.summary === "string") {
        const { text: gs } = enforceGrounding(cleanSummary(json.summary), allowed);
        summary = gs || undefined;
      }
      const tip = { text: grounded || result.tip.tip, severity: result.tip.severity, summary };
      // `lapId` stamps WHICH lap this debrief describes. The Coach Log can be
      // pinned to an older lap while new laps keep completing behind it, and text
      // about a lap you aren't looking at is worse than no text at all.
      setLastAdvice({ text:tip.text, severity:tip.severity, summary:tip.summary, time:Date.now(), lap:true, lapId: lapId ?? null });
      return tip.text || null;
    } catch (e) {
      if (e.name!=="AbortError") {
        setLastAdvice({ text: e.userMessage ? `⚠ ${e.userMessage}` : providerErr(),
          time: Date.now(), error: true, lapId: context.lapId ?? null });
      }
      return null;
    } finally {
      // Only this request may clear the spinner — a superseded (aborted) request
      // finishing must not blank it while the newer one is still in flight.
      if (abortRef.current === ctrl) setAsking(false);
    }
  }, [llmConfig]);

  return { askLap, lastAdvice, asking };
}

// One shared empty array for "this lap has no such channel". A fresh `|| []` in a
// render path is a new identity every time, which silently defeats any memo or
// prop comparison downstream of it.
const EMPTY_ARR = Object.freeze([]);

// ─── TRACK MAP ────────────────────────────────────────────────────────────────
// Project a world-position path into screen space and colour each segment via a
// caller-supplied colorAt(point, i). `path` points carry x/z (required) plus
// whatever fields colorAt reads (pct, throttle, brake, …).
function buildMapGeometry(path, W, H, colorAt) {
  const xs = path.map(p => p.x), zs = path.map(p => p.z);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minZ = Math.min(...zs), maxZ = Math.max(...zs);
  const dataW = (maxX - minX) || 1, dataH = (maxZ - minZ) || 1;
  const pad = 18;
  const scale = Math.min((W - 2 * pad) / dataW, (H - 2 * pad) / dataH);
  const offX = (W - dataW * scale) / 2, offY = (H - dataH * scale) / 2;
  // Map world (x, z) straight to screen (x grows right, z grows down). Do NOT flip
  // Z here — the Analytics map (DrivingLinesView) plots z directly as screen-Y, so
  // flipping it made the Live/Dashboard/exported maps a mirror image of it.
  const proj = (x, z) => [offX + (x - minX) * scale, offY + (z - minZ) * scale];

  const screen = path.map(p => ({ src: p, xy: proj(p.x, p.z) }));
  const segs = [];
  for (let i = 0; i < screen.length - 1; i++) {
    segs.push({ a: screen[i].xy, b: screen[i + 1].xy, color: colorAt(screen[i].src, i) });
  }
  const outline = "M " + screen.map(p => p.xy.join(",")).join(" L ");
  return { proj, segs, outline };
}

// Dashboard map: colour each segment by the strategy zone it falls in, honouring the
// LIVE granular filters (legendKeyFor keys). A false category neutralises that zone's
// colour (ZONE_OFF_COLOR). Un-cued segments use the "normal" toggle: false hides them
// (returns null → the segment isn't drawn, leaving just the outline). Omitted/
// undefined filters → everything coloured.
function buildTrackMapGeometry(recordedPath, zones, W, H, filters) {
  return buildMapGeometry(recordedPath, W, H, (p) => {
    const zone = zones.find(z => p.pct >= z.start && p.pct <= z.end);
    if (!zone) return filters?.normal === false ? null : ZONE_OFF_COLOR;
    const shown = !filters || filters[legendKeyFor(zone)] !== false;
    return shown ? zoneFill(zone) : ZONE_OFF_COLOR;
  });
}

// Render outline + coloured segments + a colour legend to a 2×-scaled canvas and
// download it as PNG or JPG, matching what's on screen. Dark background is filled
// first, so JPG (no alpha) comes out opaque.
function exportMapImage({ segs, outline, filters, legend, name, format = "png", W = 240, H = 240 }) {
  if (!segs || !outline) return;
  const S = 2, legendH = 34;
  const canvas = document.createElement("canvas");
  canvas.width = W * S; canvas.height = (H + legendH) * S;
  const ctx = canvas.getContext("2d");
  ctx.scale(S, S);

  ctx.fillStyle = "#0a0a0a";
  ctx.fillRect(0, 0, W, H + legendH);

  ctx.lineJoin = "round"; ctx.lineCap = "round";
  const path = new Path2D(outline);
  ctx.strokeStyle = "#111"; ctx.lineWidth = 10; ctx.stroke(path);

  ctx.globalAlpha = 0.9; ctx.lineWidth = 6;
  for (const s of segs) {
    if (!s.color) continue; // hidden segment (e.g. "None" toggled off)
    ctx.strokeStyle = s.color;
    ctx.beginPath(); ctx.moveTo(s.a[0], s.a[1]); ctx.lineTo(s.b[0], s.b[1]); ctx.stroke();
  }
  ctx.globalAlpha = 1;

  const items = legend.filter(([, , key]) => key == null || !filters || filters[key] !== false);
  ctx.font = "9px system-ui, sans-serif"; ctx.textBaseline = "middle";
  let lx = 8; const ly = H + legendH / 2;
  for (const [c, l] of items) {
    ctx.fillStyle = c; ctx.fillRect(lx, ly - 4, 8, 8);
    ctx.fillStyle = "#888"; ctx.fillText(l, lx + 11, ly);
    lx += 11 + ctx.measureText(l).width + 12;
  }

  const jpg = format === "jpg" || format === "jpeg";
  canvas.toBlob((blob) => {
    if (!blob) return;
    const safe = (name || "live").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    const ext = jpg ? "jpg" : "png";
    // saveBlob keeps the anchor download on desktop and takes the native Save
    // dialog on Android, where an anchor download is inert (no download manager
    // is wired to the WebView) and the picker hands back a content:// URI.
    saveBlob(blob, `f1-trackmap-${safe}.${ext}`, { mime: jpg ? "image/jpeg" : "image/png", ext });
  }, jpg ? "image/jpeg" : "image/png", 0.92);
}

function TrackMap({ telemetry, zones, recordedPath, filters, corners=[], W=280, H=280, fill=false }) {
  // When we have enough world-position samples — either a saved outline or the
  // current drive's accumulated path — draw the ACTUAL circuit; otherwise show a
  // plain placeholder until the first lap maps the track.
  const useReal = recordedPath && recordedPath.length >= 20;

  // Geometry is memoised on bin COUNT (not array identity) so the expensive
  // outline/segment build only reruns when a new ~12 m bin lands — not on every
  // 30 Hz telemetry tick. The live car dot below stays at full rate (it reads
  // proj + telemetry.worldX outside the memo).
  const geo = useMemo(
    () => (useReal ? buildTrackMapGeometry(recordedPath, zones, W, H, filters) : null),
    [useReal, recordedPath?.length, zones, filters, W, H] // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Real-world corner markers ("T1 – Abbey"), each placed at the recorded path
  // point nearest its apex fraction, then projected into screen space. Recomputed
  // only when the geometry rebuilds (not per telemetry tick).
  const cornerMarks = useMemo(() => {
    if (!geo || !recordedPath?.length || !corners?.length) return [];
    return corners.map((c) => {
      let best = recordedPath[0], bestD = Infinity;
      for (const p of recordedPath) {
        const d = Math.abs((p.pct ?? 0) - c.f);
        if (d < bestD) { bestD = d; best = p; }
      }
      const [x, y] = geo.proj(best.x, best.z);
      return { x, y, label: cornerLabel(c) };
    });
  }, [geo, recordedPath?.length, corners]); // eslint-disable-line react-hooks/exhaustive-deps

  // The STATIC half of the map — outline, ~400 coloured segments, corner labels —
  // built once per geometry change and held as a memoised element tree.
  //
  // `geo` above was already memoised, but turning it into elements happened in the
  // JSX body, so the .map() re-ran on every 30 Hz telemetry tick and React
  // reconciled the whole circuit ~30×/s for the entire time the driver is on the
  // Live screen. Returning the IDENTICAL element object lets React skip the
  // subtree wholesale (element identity bail-out). The car dot below is
  // deliberately left outside this — it's the one thing that must move at full
  // rate, and it's two nodes.
  const staticMap = useMemo(() => {
    if (!geo) return null;
    return (
      <>
        <path d={geo.outline} fill="none" stroke="#111" strokeWidth={10} strokeLinejoin="round" strokeLinecap="round" />
        {geo.segs.map((s, i) => (
          s.color ? (
            <line key={i} x1={s.a[0]} y1={s.a[1]} x2={s.b[0]} y2={s.b[1]}
              stroke={s.color} strokeWidth={6} strokeLinecap="round" opacity={0.9} />
          ) : null
        ))}
        {cornerMarks.map((m, i) => (
          <g key={i} pointerEvents="none">
            <circle cx={m.x} cy={m.y} r={4} fill="#0b0e14" stroke="#5b6b8c" strokeWidth={1.5} />
            <text x={m.x + 7} y={m.y + 3} fill="#aeb8cc" fontSize={11} fontWeight={700}
              style={{ fontFamily: "inherit" }}>{m.label}</text>
          </g>
        ))}
      </>
    );
  }, [geo, cornerMarks]);

  if (useReal && geo) {
    const car = (typeof telemetry.worldX === "number" && typeof telemetry.worldZ === "number")
      ? geo.proj(telemetry.worldX, telemetry.worldZ) : null;

    return (
      <svg width={fill?"100%":W} height={fill?"100%":H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" style={{ display: "block", ...(fill?{width:"100%",height:"100%"}:null) }}>
        {staticMap}
        {car && (
          <>
            <circle cx={car[0]} cy={car[1]} r={8} fill="#111" stroke={getThrottleColor(telemetry.throttle)} strokeWidth={3} />
            <circle cx={car[0]} cy={car[1]} r={3} fill="#fff" />
          </>
        )}
      </svg>
    );
  }

  // ── Placeholder: no saved outline yet and the first lap hasn't been mapped ──
  return (
    <svg width={fill?"100%":W} height={fill?"100%":H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" style={{ display: "block", ...(fill?{width:"100%",height:"100%"}:null) }}>
      <text x={W/2} y={H/2 - 10} textAnchor="middle" dominantBaseline="middle"
        fill="#2a2a2a" fontSize={16} letterSpacing={3}
        style={{ textTransform: "uppercase", fontFamily: "inherit", fontWeight: 700 }}>
        Track Map
      </text>
      <text x={W/2} y={H/2 + 14} textAnchor="middle" dominantBaseline="middle"
        fill="#222831" fontSize={11} letterSpacing={1}
        style={{ fontFamily: "inherit", fontWeight: 600 }}>
        Drive a lap to map this circuit
      </text>
    </svg>
  );
}

function lapSourceLabel(s) {
  if (s.lapNumber) return `Lap ${s.lapNumber} · ${s.lapTime ? fmtTime(s.lapTime) : "—"}${s.invalid ? " · ⚠ INVALIDATED" : ""}`;
  const m = s.meta || {};
  // A reference pulled off the leaderboard reads as somebody else's lap, because
  // that's what it is — the driver needs to tell it apart from a trace they
  // loaded from a file at a glance.
  if (s.source === "leaderboard") {
    return `🏆 ${m.driver || "?"} · ${m.track || "?"}${m.lapTime ? ` · ${fmtTime(m.lapTime)}` : ""}`;
  }
  const parts = [m.driver || "?", m.track || "?"];
  if (m.session) parts.push(m.session);
  if (m.tyres)   parts.push(m.tyres);
  if (m.lapTime) parts.push(fmtTime(m.lapTime));
  return `Ref · ${parts.join(" · ")}`;
}

// ─── LIVE TELEMETRY BOUNDARY ──────────────────────────────────────────────────
// The one place in this tree that re-renders at the telemetry rate. It subscribes
// to the store and calls `children(tel)`, so a new snapshot re-renders THIS
// component and its subtree — the Live screen and its track map — and nothing
// above it. Everything else those leaves need is captured by the render closure
// from the hub's last render, which is exactly the right staleness: those props
// only move when the hub's own state does, and then the hub re-renders and hands
// down a fresh closure.
//
// A render prop rather than making LiveScreen subscribe for itself, because the
// map is handed in as an element (`mapSlot`) built in the hub's JSX: one boundary
// covers both leaves and neither component's prop contract had to change.
function LiveTelemetry({ children }) {
  const tel = useLiveTelemetry();
  return children(tel);
}

// ─── MAIN APP ─────────────────────────────────────────────────────────────────
export default function BoxBoxApp({ onOpenCalibrator, changes = [], recoveryFailed = false }) {
  // UI state
  const [tab,        setTab]        = useState("dashboard");
  // The OUTERMOST Android back layer: with every modal closed, back walks out to
  // the Dashboard before it is allowed to leave the app at all. Registered here,
  // first, so it sits at the BOTTOM of the stack — modals mount later and are
  // asked first. From the Dashboard it declines, and the activity finishes as
  // any other app's would.
  useAndroidBack(() => {
    if (tab === "dashboard") return false;
    setTab("dashboard");
    return true;
  });
  const [audioOn,    setAudioOn]    = useState(true);
  // Independent of the track audio cues: when on, the AI's per-lap "Next Lap
  // Focus" tip is read through the headset. Toggled from the focus panel itself.
  const [focusAudioOn, setFocusAudioOn] = useState(true);
  // Switch-Driver modal (the Shell driver chip + the Dashboard "Switch Driver"
  // button open it). Car-Setup modal holds the chosen lap's setup snapshot or null.
  const [switchDriverOpen, setSwitchDriverOpen] = useState(false);
  const [carSetup, setCarSetup] = useState(null); // { track, time, date, color, setup } | null
  // Which trace panels the Telemetry studio shows (ids match its PANELS registry).
  // Persisted per install; merged over the defaults so future panel ids appear
  // enabled instead of vanishing for drivers with an older saved selection.
  const [visibleTraces, setVisibleTraces] = usePersistentState("f1coach.visibleTraces", TRACE_DEFAULTS, {
    read: (raw) => { const s = JSON.parse(raw); return s ? { ...TRACE_DEFAULTS, ...s } : undefined; },
    write: JSON.stringify,
  });
  // ── Shared Analytics playback timeline ──
  // One clock for the whole Overview: the playing flag here, the 0–1 lap-distance
  // playhead in lib/playheadStore.js (read by the two views that draw it), so Play
  // / scrubbing in either moves the cars and the trace cursor together. The rAF
  // loop that advances it lives in DrivingLinesView (it owns duration/speed/loop).
  const [anaPlaying, setAnaPlaying] = useState(false);
  // Refuse to hide the last visible trace — an all-empty studio is never useful.
  const toggleTrace = (id) => setVisibleTraces((v) => {
    const on = v[id] !== false;
    if (on && Object.values(v).filter(Boolean).length <= 1) return v;
    return { ...v, [id]: !on };
  });


  // Seconds of lead on every voice cue (see CALL_LEAD). Persisted, and clamped on
  // the way in so a hand-edited value can't put a call half a lap early.
  const [leadSeconds, setLeadSeconds] = usePersistentState(LS_CALL_LEAD, CALL_LEAD.default, {
    read: (raw) => { const v = parseFloat(raw); return isFinite(v) ? clamp(v, CALL_LEAD.min, CALL_LEAD.max) : undefined; },
  });

  // Live screen per-category toggles, driven by the track-map legend chips. Each key
  // (legendKeyFor categories) governs BOTH whether that category is colour-coded on
  // the live track map AND whether its voice cue fires — toggle a chip off and that
  // skill goes dark on the map and silent over the headset. "normal" hides un-cued
  // track segments AND gates the ERS-off "None" cue (see legendKeyFor). (The Compare
  // maps keep their own coarser mapFilters.)
  const [liveCues, setLiveCues] = useState({
    brake:true, lico:true, lift:true, ers1:true, ers2:true, ers3:true, normal:true,
  });

  // Config
  // UDP port the in-process telemetry core listens on for the game's telemetry.
  // Default 20777 (the game's default), but some users run a tool that receives
  // that stream and rebroadcasts it on another port — so this is configurable. The
  // number is pushed to the native core via the `set_udp_port` command (it rebinds
  // its listener live).
  const [udpPort, setUdpPort] = usePersistentState("f1coach.udpPort", 20777, {
    read: (raw) => { const n = parseInt(raw, 10); return n >= 1 && n <= 65535 ? n : undefined; },
  });

  // Demo mode: the native core synthesises a lap so the whole pipeline (recorder,
  // coaching, FFB, track map) can be exercised with no game running. Two ways in,
  // and they have to agree:
  //   • the `F1_FAKE=1` env var, read by the core at startup;
  //   • this toggle, persisted per install.
  // So we don't push the saved preference until we've asked the core what it
  // started as — otherwise a saved "off" would immediately cancel an F1_FAKE=1
  // launch. Once synced, the toggle is the source of truth.
  const [fakeMode, setFakeMode] = useState(() => localStorage.getItem("f1coach.fakeMode") === "1");
  const [fakeSynced, setFakeSynced] = useState(!inTauri);
  useEffect(() => {
    if (!inTauri) return;
    let cancelled = false;
    invoke("get_fake_mode")
      .then((coreOn) => { if (!cancelled && coreOn) setFakeMode(true); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setFakeSynced(true); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!fakeSynced) return; // still reading the core's startup state
    try { localStorage.setItem("f1coach.fakeMode", fakeMode ? "1" : "0"); } catch { /* use in memory */ }
    coreInvoke("set_fake_mode", { enabled: fakeMode });
  }, [fakeMode, fakeSynced]);

  // LLM backend — OpenRouter cloud. Persisted so the user doesn't re-enter their
  // key/model each session.
  const [openRouterKey,   setOpenRouterKey]   = usePersistentState("f1coach.openRouterKey", "");
  const [openRouterModel, setOpenRouterModel] = usePersistentState("f1coach.openRouterModel", DEFAULT_OPENROUTER_MODEL,
    { read: (raw) => raw || undefined });

  // One config object threaded to the LLM call sites (tips + debrief).
  const llmConfig = useMemo(
    () => ({ openRouterKey, openRouterModel }),
    [openRouterKey, openRouterModel]
  );

  // Live reachability of the LLM backend — polls on mount, on config change, and on
  // a slow interval. This drives the header
  // AI pill and the "auto" coach gate so they reflect whether the model can actually
  // be reached, not just that one is configured (previously these only flipped on
  // after a manual "Test" click, so auto-coaching never started on its own).
  const llmHealth = useLlmHealth(llmConfig);
  const llmOnline = llmHealth === "online";

  // One-shot check on boot for a newer GitHub release; surfaced as a banner on
  // the dashboard. null until (and unless) a newer version is published.
  const appUpdate = useUpdateCheck();

  // Speed units — the telemetry core always reports km/h; the driver can read km/h or
  // mph across the Live KPIs, Telemetry readouts and Corner table. Persisted.
  const [units, setUnits] = usePersistentState("f1coach.units", "km/h", { read: (raw) => raw || undefined });

  // Master switch for the online leaderboards. Off means the app makes no
  // leaderboard request at all — not a failed one, none — which is the only
  // honest way to offer "leave me out of this".
  const [leaderboardEnabled, setLeaderboardEnabled] = usePersistentState(LS_ENABLED, true,
    { read: readBool01, write: writeBool01 });

  // Tyre temp units — the telemetry core always reports °C; the driver can read °C or °F
  // in the Telemetry Studio's Tyre Temps panel. Persisted.
  const [tempUnits, setTempUnits] = usePersistentState("f1coach.tempUnits", "°C", { read: (raw) => raw || undefined });

  // Voice preferences — persisted across sessions
  const [voicePrefs, setVoicePrefs] = useState(() => {
    try { return JSON.parse(localStorage.getItem("f1coach.voicePrefs") || "{}"); }
    catch { return {}; }
  });
  useEffect(() => {
    try { localStorage.setItem("f1coach.voicePrefs", JSON.stringify(voicePrefs)); } catch { /* roster carries prefs */ }
  }, [voicePrefs]);

  // Active team skin — recolours the whole app by swapping CSS custom properties
  // on <html> (see lib/ui/skins.js). "default" is the original dark navy palette.
  // The global key is the seed default; the choice is also remembered per driver
  // (in .prefs) alongside units/voicePrefs below.
  const [activeSkin, setActiveSkin] = useState(() => {
    const s = localStorage.getItem("f1coach.skin");
    return isSkin(s) ? s : DEFAULT_SKIN;
  });
  useEffect(() => {
    try { localStorage.setItem("f1coach.skin", activeSkin); } catch { /* roster carries prefs */ }
    applySkin(activeSkin);
  }, [activeSkin]);

  // Driver profiles — more than one person can use the app and keep their laps
  // (and therefore their dashboard stats) separate. Simple name-based profiles: a
  // persisted list of names + the active one. Laps are scoped by meta.driver in
  // IndexedDB (see useLapRecorder + lapStore), so switching driver swaps history.
  // Profiles are rich objects { name, number, team, color }; `activeDriver` stays
  // the NAME (the key laps are scoped by in IndexedDB). Old string[] rosters are
  // migrated on read so existing users keep their drivers + laps.
  const [initialRoster] = useState(() => {
    let drivers = [{ name: "You", number: "", team: "", color: LIVERY_COLORS[0] }];
    let active = null;
    try {
      active = localStorage.getItem("f1coach.activeDriver");
      const saved = JSON.parse(localStorage.getItem("f1coach.drivers") || "null");
      if (Array.isArray(saved) && saved.length) {
        drivers = saved.map((d, i) => ({
          number: "", team: "", color: LIVERY_COLORS[i % LIVERY_COLORS.length],
          ...(typeof d === "string" ? { name: d } : d),
        }));
      }
    } catch { /* use defaults */ }
    return lapStore.applyChanges(drivers, active, changes);
  });
  const [drivers, setDrivers] = useState(initialRoster.drivers);
  const [activeDriver, setActiveDriver] = useState(initialRoster.activeDriver);
  const [revision, setRevision] = useState(0);
  const [pendingChange, setPendingChange] = useState(changes.at(-1)?.id);
  const [rosterError, setRosterError] = useState(null);
  useEffect(() => {
    let cancelled = false;
    lapStore.saveRoster(drivers, activeDriver, pendingChange).then(() => {
      if (cancelled) return;
      setRosterError(null);
      if (pendingChange) setPendingChange(undefined);
    }).catch(() => {
      if (!cancelled) setRosterError("Could not save driver preferences. Free some storage and try again.");
    });
    return () => { cancelled = true; };
  }, [drivers, activeDriver, pendingChange]);
  const driverNames = useMemo(() => drivers.map(d => d.name), [drivers]);
  const driverKey = driverNames.join("\u0000"); // stable dep: changes only when the roster's names do (NUL-joined so names can't collide)
  const activeDriverObj = useMemo(
    () => drivers.find(d => d.name === activeDriver) || drivers[0] || null, [drivers, activeDriver]);
  // Latest roster, read inside effects/callbacks that shouldn't re-run on every edit.
  const driversRef = useRef(drivers);
  driversRef.current = drivers;
  // Keep activeDriver valid — default to the first profile if unset or removed.
  useEffect(() => {
    if (!activeDriver || !driverNames.includes(activeDriver)) setActiveDriver(driverNames[0] || null);
  }, [driverNames, activeDriver]);

  // Per-driver profile photos. The image itself lives in IndexedDB (lapStore,
  // keyed by name); here we keep a lightweight name → dataUrl map for rendering.
  const [avatars, setAvatars] = useState({});
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const out = {};
      for (const nm of driverNames) {
        const a = await lapStore.getAvatar(nm);
        if (a) out[nm] = a;
      }
      if (!cancelled) setAvatars(out);
    })();
    return () => { cancelled = true; };
  }, [driverKey, revision]); // eslint-disable-line react-hooks/exhaustive-deps

  // Per-driver settings: each profile remembers its own speed units, voice + team
  // skin. The live `units`/`voicePrefs`/`activeSkin` state is hydrated from the
  // active driver on switch and written back on edit. The global f1coach.* keys
  // remain the seed default a brand-new (or migrated, prefs-less) profile inherits.
  const lastPrefsDriver = useRef(null);
  // Reapply preferences even when an import replaces the current name.
  useEffect(() => {
    if (!activeDriver) return;
    const p = driversRef.current.find(d => d.name === activeDriver)?.prefs;
    setUnits(p?.units ?? (localStorage.getItem("f1coach.units") || "km/h"));
    setTempUnits(p?.tempUnits ?? (localStorage.getItem("f1coach.tempUnits") || "°C"));
    try { setVoicePrefs(p?.voicePrefs ?? JSON.parse(localStorage.getItem("f1coach.voicePrefs") || "{}")); }
    catch { setVoicePrefs({}); }
    const s = p?.skin ?? localStorage.getItem("f1coach.skin");
    setActiveSkin(isSkin(s) ? s : DEFAULT_SKIN);
  }, [activeDriver, revision]);
  // Persist live units/voicePrefs/skin back onto the active driver — but skip the
  // switch tick, where they still hold the previous driver's values.
  useEffect(() => {
    if (lastPrefsDriver.current !== activeDriver) { lastPrefsDriver.current = activeDriver; return; }
    setDrivers(prev => {
      const idx = prev.findIndex(d => d.name === activeDriver);
      if (idx < 0) return prev;
      const cur = prev[idx], pp = cur.prefs;
      if (pp && pp.units === units && pp.tempUnits === tempUnits && pp.skin === activeSkin && JSON.stringify(pp.voicePrefs || {}) === JSON.stringify(voicePrefs || {})) return prev;
      const next = prev.slice();
      next[idx] = { ...cur, prefs: { units, tempUnits, voicePrefs, skin: activeSkin } };
      return next;
    });
  }, [units, tempUnits, voicePrefs, activeSkin, activeDriver]);

  // Connection state. Note what is NOT here: the live snapshot. It lives in
  // lib/telemetryStore.js, outside React, because as hub state it re-rendered
  // every mounted screen about thirty times a second. `wsConnected` stays — it is
  // edge-triggered ("is the game sending at all"), so it changes a handful of
  // times a session, and the Shell, the auto-tab effect and useAndroidDevice all
  // read it.
  const [wsConnected,  setWsConnected]  = useState(false);
  // The core's whole status — Settings reads bindError / wrongFormat from it to
  // explain WHY nothing is arriving, rather than only that nothing is.
  const [coreStatus,   setCoreStatus]   = useState(null);
  // A drive "session": a fresh id minted each time live telemetry connects, so
  // laps recorded during one connection share it and the dashboard can count
  // distinct sessions per driver.
  const [sessionId,    setSessionId]    = useState(null);

  // Reference traces. The active reference can be a loaded trace OR a lap driven
  // this session; it drives both the Compare overlay and the live coaching zones.
  const [refTraces,     setRefTraces]     = useState([]);
  const [activeTraceId, setActiveTraceId] = useState(null);

  // The loaded reference trace (if any) supplies a track-name fallback before any
  // live telemetry has identified the circuit. Resolved from refTraces only, so it
  // doesn't depend on storedLaps (which comes out of the recorder downstream).
  const loadedRefTrace = useMemo(() => refTraces.find(t=>t.id===activeTraceId)||null, [refTraces,activeTraceId]);

  // Rehydrate the references this driver downloaded from the leaderboard. They're
  // persisted (unlike file-loaded traces, where the user still has the file)
  // because the app has to work with no network: a reference pulled on Tuesday
  // has to still be there for Saturday's offline race weekend, and it's what
  // every corner call and the whole debrief are measured against.
  //
  // File-loaded traces in the list are kept — only the persisted set is replaced,
  // so switching driver swaps whose references are loaded without discarding a
  // trace the user just opened from disk.
  useEffect(() => {
    let cancelled = false;
    if (!activeDriver) { setRefTraces(prev => prev.filter(t => t.source !== "leaderboard")); return; }
    lapStore.getRefTraces(activeDriver).then(rows => {
      if (cancelled) return;
      const restored = rows.map(r => ({ ...r.trace, id: r.key, source: "leaderboard" }));
      setRefTraces(prev => [...restored, ...prev.filter(t => t.source !== "leaderboard")]);
    });
    return () => { cancelled = true; };
  }, [activeDriver, revision]);

  // The slow-moving telemetry facts this hub genuinely needs: which circuit, which
  // session type, which compound is on the car, the game's session UID and the
  // track length. The object's identity only changes when one of those does (see
  // lib/telemetryStore.js), so reading it here costs a handful of renders a
  // session rather than thirty a second. Every per-tick channel is read either by
  // the Live tab's own telemetry boundary or by one of the three per-tick
  // subscribers further down, none of which re-render this component.
  const telId = useTelemetryIdentity();

  // Identify the circuit from the m_trackId the telemetry core forwards in each snapshot.
  const trackInfo = useMemo(() => getTrack(telId.trackId ?? -1), [telId.trackId]);

  // Coarse game mode (Time Trial / Qualifying / …) from the telemetry core's sessionType,
  // tagged onto each recorded lap so the dashboard can split fastest laps by mode.
  const sessionTypeLabel = useMemo(() => sessionTypeName(telId.sessionType), [telId.sessionType]);

  // Lap recording reads the snapshot straight off the telemetry store, so
  // storedLaps is available to resolve the reference and comparison laps below.
  // Laps are saved under the active driver.
  const { currentLap, readLiveMini, storedLaps, deleteLap, archiveSessionLaps, loadSessionLaps,
    writes, readError, retryRead, liveLapNumber, completedLap } = useLapRecorder({
      trackName: trackInfo?.name || loadedRefTrace?.meta?.track || null,
      driver: activeDriver, sessionId, sessionType: sessionTypeLabel, demoMode: fakeMode,
      trackId: trackInfo ? (telId.trackId ?? -1) : -1, trackSlug: trackInfo?.slug || null,
    }, revision);

  // Sign a new driver from the Settings roster form (name + optional number/team/livery/photo).
  const signDriver = useCallback(({ name, number, team, color, avatar } = {}) => {
    const nm = (name || "").trim();
    if (!nm) return;
    setDrivers(prev => prev.some(d => d.name === nm) ? prev
      : [...prev, { name: nm, number: (number || "").trim(), team: (team || "").trim(),
          color: color || LIVERY_COLORS[prev.length % LIVERY_COLORS.length] }]);
    setActiveDriver(nm);
    if (avatar) { setAvatars(prev => ({ ...prev, [nm]: avatar })); lapStore.putAvatar(nm, avatar); }
  }, []);
  // Remove a driver (and their laps + photo). Guarded so the roster is never empty.
  const deleteDriver = useCallback((name) => {
    const nm = (name || "").trim();
    const list = driversRef.current;
    if (!nm || list.length <= 1 || !list.some(d => d.name === nm)) return;
    try { writes.checkSaved(nm); } catch (error) { alert(error.message); return; }
    setDrivers(prev => prev.filter(d => d.name !== nm));
    setAvatars(prev => { const next = { ...prev }; delete next[nm]; return next; });
    // Everything keyed by the driver's name goes with them. Track maps and
    // downloaded references used to be left behind, so a new profile signed
    // under the same name later inherited a stranger's saved circuits and refs.
    lapStore.clearLaps(nm);
    lapStore.deleteAvatar(nm);
    lapStore.clearTrackMaps(nm);
    lapStore.clearRefTraces(nm);
  }, [writes]);
  // Edit an existing driver profile from the Settings roster. Name, number, team,
  // livery and photo are all editable. Renaming re-files the driver's laps, photo
  // and track maps in IndexedDB (lapStore.renameDriver) and follows the active
  // selection so the cockpit stays on the same person. `avatar` is a data URL (new
  // photo), null (removed) or undefined (left unchanged). Resolves true on success,
  // false if the profile is gone or the new name collides with another one.
  const editDriver = useCallback(async (originalName, { name, number, team, color, avatar } = {}) => {
    const on = (originalName || "").trim();
    const nm = (name || "").trim();
    if (!on || !nm) return false;
    const list = driversRef.current;
    const original = list.find(d => d.name === on);
    if (!original) return false;
    const renamed = nm !== on;
    if (renamed && list.some(d => d.name === nm)) return false;

    const updated = { ...original, name: nm, number: (number || "").trim(),
      team: (team || "").trim(), color: color || original.color };
    if (renamed) {
      writes.checkSaved(on);
      writes.checkSaved(nm);
      const id = await lapStore.renameDriver(on, updated, avatar);
      setPendingChange(id);
      if (activeDriver === on) setActiveDriver(nm);
    } else if (avatar !== undefined) {
      if (avatar) await lapStore.putAvatar(nm, avatar);
      else await lapStore.deleteAvatar(nm);
    }
    setDrivers(prev => prev.map(d => d.name === on ? updated : d));
    setAvatars(prev => {
      const next = { ...prev };
      const photo = avatar === undefined ? prev[on] : avatar;
      delete next[on];
      if (photo) next[nm] = photo;
      return next;
    });
    return true;
  }, [activeDriver, writes]);

  // "Reset" the Session Laps panel. Archiving the current laps hides them from the
  // live Session-Laps / Analytics views permanently (the flag is persisted in
  // IndexedDB, so they don't reappear on the next launch) while every lap stays in
  // history — PBs, dashboard stats and trends read all laps and are untouched. A
  // fresh sessionId then scopes the panel to whatever is driven next. Used by both
  // the manual button and the auto-reset effect below.
  const resetSessionLaps = useCallback(() => {
    archiveSessionLaps();
    setSessionId(`s-${Date.now()}`);
    // Also clear the Analytics reference selection — the old reference belongs to
    // the session/track being left behind. Loaded trace files stay in the dropdown
    // to re-pick; a pre-connect reference survives because connecting mints the
    // sessionId directly, not through this handler.
    setActiveTraceId(null);
  }, [archiveSessionLaps]);

  // ─── PROFILE BACKUP / IMPORT ───────────────────────────────────────────────
  // Save the ACTIVE driver's whole profile (roster entry + prefs + photo + every
  // lap with telemetry + saved track maps) to one .json file. Returns the counts
  // so Settings can report what was written. See lib/profileBackup.js.
  const exportProfile = useCallback(async () => {
    const d = driversRef.current.find(x => x.name === activeDriver) || driversRef.current[0];
    if (!d) throw new Error("No driver to export.");
    writes.checkSaved(d.name);
    return exportProfileFile(d);
  }, [activeDriver, writes]);

  const importProfile = useCallback(async (payload, { name, overwrite } = {}) => {
    const target = (name || payload?.driver?.name || "").trim();
    const list = driversRef.current;
    const existing = list.find(d => d.name === target);
    if (existing && !overwrite) throw new Error("That name is already on the roster.");
    writes.checkSaved(target);
    const entry = await importProfileData(payload, { name: target, overwrite,
      fallbackColor: existing?.color || LIVERY_COLORS[list.length % LIVERY_COLORS.length] });
    const { name: driverName, number, team, color, prefs, changeId } = entry;
    const driver = { name: driverName, number, team, color, prefs };
    setDrivers(prev => lapStore.applyChanges(prev, null, [{ driver }]).drivers);
    setPendingChange(changeId);
    setActiveDriver(target);
    setRevision(v => v + 1);
    return entry;
  }, [writes]);

  // Auto-reset the Session Laps panel only when the drive moves to a different
  // circuit. Session type is deliberately NOT a trigger: staying on the same
  // track across multiple sessions (e.g. several practice sessions) keeps all
  // laps together so they aggregate for more intensive practice. The user can
  // still reset manually for a fresh start. Only a known→different-known track
  // change resets, so the first telemetry after connect (unknown → real) and
  // menu blips (real → -1 → same real) never fire a spurious reset.
  const prevTrackRef = useRef(null);
  useEffect(() => {
    const trackId = telId.trackId;
    const tValid = typeof trackId === "number" && trackId >= 0; // -1/undefined = no session
    if (tValid) {
      if (prevTrackRef.current != null && prevTrackRef.current !== trackId) resetSessionLaps();
      prevTrackRef.current = trackId;
    }
  }, [telId.trackId, resetSessionLaps]);

  // Laps belonging to the current drive, scoped by sessionId exactly like the Live
  // screen's Session Laps panel (both go through visibleSessionLaps). The Analytics
  // screen renders its lap-data panels + the reference/driven dropdowns from this —
  // not the full history — so they reset in lock-step: a fresh sessionId, from the
  // reset button or the auto-reset above, empties it. With no live session (idle /
  // pre-connect) it scopes to the LAST driven session, not every saved lap.
  const sessionLaps = useMemo(
    () => visibleSessionLaps(storedLaps, sessionId),
    [storedLaps, sessionId]);

  // Open the Live view automatically the moment telemetry first connects — but not
  // while the user is mid-analysis on Compare (or already on Live), so we never yank
  // them away. Connecting usually happens from Setup, so that tab DOES hand off.
  // FIRST connect only: "receiving" also flaps on a game pause (packets stop), and
  // re-switching on every resume would pull the user off whatever tab they're on.
  const autoTabDoneRef = useRef(false);
  useEffect(() => {
    if (wsConnected && !autoTabDoneRef.current) {
      autoTabDoneRef.current = true;
      if (tab !== "compare" && tab !== "live") setTab("live");
    }
  }, [wsConnected, tab]);

  const [comparisonLapId, setComparisonLapId] = useState("live");

  // The circuit the driver's current laps belong to — the anchor for scoping every
  // coaching input to ONE track (compare apples with apples). Prefer the live-
  // identified circuit; fall back to the newest saved lap's own track. Deliberately
  // NOT trackName, which falls back to the reference's track — that would let a
  // wrong-track reference redefine "the driven track" and hide a real mismatch.
  const drivenTrackName = useMemo(() => {
    if (trackInfo?.name) return trackInfo.name;
    // The NEWEST lap by recording time, not the last array element — a session
    // file load appends older laps at the end.
    let newest = null;
    for (const l of storedLaps) {
      if (l.meta?.track && (newest == null || (l.recordedAt || 0) > (newest.recordedAt || 0))) newest = l;
    }
    return newest?.meta?.track || null;
  }, [trackInfo, storedLaps]);

  // Laps the coach is allowed to reason about:
  //   • THIS circuit only — a lap at Silverstone is never analysed against laps from
  //     another track (mixed history produced nonsense cross-track claims);
  //   • game-valid only (isRankable drops track-limits/corner-cut deleted laps);
  //   • the same side of the demo line (isDemoLap). Demo Mode replays somebody
  //     else's real race, so its laps must never become the benchmark a driven lap
  //     is measured against — and, replaying, the driver should be compared with
  //     the replay's own laps rather than their real history at this circuit.
  const trackLaps = useMemo(
    () => storedLaps.filter((l) =>
      isRankable(l) && isDemoLap(l) === !!fakeMode && sameTrack(l.meta?.track, drivenTrackName)),
    [storedLaps, drivenTrackName, fakeMode]);

  // The newest lap on this circuit — what the driver is being coached on AS THEY
  // DRIVE, and the default subject of the Coach Log.
  const latestTrackLap = trackLaps.length ? trackLaps[trackLaps.length - 1] : null;

  // ── The lap the COACH LOG is analysing ────────────────────────────────────
  // Shared with the Analytics "Driven Lap" selector, so choosing a lap on either
  // screen moves both. Analytics' "live" option is the lap IN PROGRESS: it has no
  // lap time and only partial samples, so it can't be analysed — for the coach it
  // means "follow the newest completed lap", which is the pre-selector behaviour.
  // Anything else resolves within trackLaps, so a stale id can never point the
  // coach at another circuit's lap.
  const coachLap = useMemo(() => {
    if (comparisonLapId === "live") return latestTrackLap;
    return trackLaps.find((l) => l.id === comparisonLapId) || latestTrackLap;
  }, [comparisonLapId, trackLaps, latestTrackLap]);
  // Is the Coach Log pinned to an earlier lap rather than following the newest?
  const coachLapPinned = !!coachLap && !!latestTrackLap && coachLap.id !== latestTrackLap.id;

  // The car on track right now, as a lap-shaped profile for matchReference — see
  // the live/coach verdicts further down for why it's read off telemetry.
  const liveProfileLap = useMemo(() => ({
    tyre: { visual: telId.tyreVisual },
    meta: { track: drivenTrackName, sessionType: sessionTypeLabel },
  }), [telId.tyreVisual, drivenTrackName, sessionTypeLabel]);

  // ── The reference ────────────────────────────────────────────────────────
  // ONLY ever the driver's own choice: a loaded trace or a lap picked in Analytics,
  // by id; null = no reference. Nothing is picked on the driver's behalf.
  //
  // There was an automatic pick (the fastest comparable lap on this circuit) and it
  // was removed on purpose. Everything coached hangs off the reference — the zones,
  // and so the spoken corner calls, the Coach Log and the debrief — so an automatic
  // one switched the radio on for drivers who had opened the app only for the FFB
  // or Analytics. Choosing a reference is also choosing what to practise against,
  // which is the driver's call to make. Session state only: every launch starts
  // with no reference and a silent radio.
  const activeTrace = useMemo(
    () => (activeTraceId ? [...refTraces, ...storedLaps].find(t=>t.id===activeTraceId)||null : null),
    [refTraces, storedLaps, activeTraceId]);

  // Strategy zones are DERIVED FROM the active reference — braking, lift-and-coast,
  // and ERS-mode (by-mode) zones detected from its throttle, brake + ERS channels.
  // Select a different reference and the zones (and coaching calls) change. No
  // reference, or one with nothing to derive from → no zones and no calls.
  const zones = useMemo(
    () => (activeTrace ? deriveZonesFromTrace(activeTrace) : []),
    [activeTrace]
  );

  // Flatten the zones into the list the announcement engine walks. Each entry
  // knows the lap-fraction of its action point (`atPct`), what to speak, and
  // what to log. An ERS zone's call IS the ERS mode. Toggles + lead time are
  // applied at fire time.
  // `silent` zones are drawn but never spoken (a deployment continuing across a
  // corner, which is not a mode change), and `callAt` carries an action point that
  // isn't the zone's leading edge — an ERS zone spans the stretch the mode is RUN,
  // but is called where the reference SET it.
  const announceCalls = useMemo(() => zones.filter(z => !z.silent).map(z => ({
    key: `z${z.id}`, type: z.type, atPct: z.callAt ?? z.start, name: z.name, ersMode: z.ersMode,
    // Granular per-category key so each legend chip mutes exactly its own cue
    // (ERS split by mode; lift distinct from lico). See legendKeyFor.
    toggleKey: legendKeyFor(z),
    beep: z.type === "ers" ? [880,0.1,"sine"]
        : z.type === "lico" ? [520,0.13,"triangle"]
        : z.type === "lift" ? [620,0.11,"triangle"]
        : [440,0.15,"square"],
    speak: z.type === "brake" ? "Brake"
         : z.type === "lico"  ? "Lift, coast"
         : z.type === "lift"  ? "Lift"
         : `${ERS_MODES[z.ersMode]}`,
    cue: z.type === "brake" ? `🛑 BRAKE: ${z.name}${z.note ? " — " + z.note : ""}`
       : z.type === "lico"  ? `〰️ LIFT & COAST: ${z.name}`
       : z.type === "lift"  ? `↘️ LIFT: ${z.name}`
       : `🔋 ERS ${ERS_MODES[z.ersMode]?.toUpperCase()}: ${z.name}`,
  })), [zones]);

  // Internals
  // Announcement engine state: which call keys have fired this lap + a remembered
  // track length so seconds-of-lead can be converted to a lap-fraction.
  const announcedRef    = useRef({ set: new Set(), lastPct: 0 });
  const lastTrackLenRef = useRef(5000);
  // Live track map: world positions accumulated into ~12 m distance bins as you
  // drive, so the map draws the actual circuit. `pathVersion` (declared with the
  // accumulating effect below) is what re-renders it when a new bin lands.
  const trackPathRef = useRef({ bins: new Map(), lastX: null, lastZ: null });

  const { speak, beep, preview, kokoro, native: nativeTts } = useAudio(voicePrefs);

  // Android only (folded away elsewhere): hold the screen on while telemetry is
  // arriving, and take the Wi-Fi multicast lock while the app is in front.
  useAndroidDevice(wsConnected);

  // When Kokoro is the engine, pre-synthesise the known corner-call phrases so
  // they fire instantly on the mark. Re-runs when the voice/speed or the set of
  // calls (i.e. the loaded trace) changes. Novel text (AI tips) synths on demand.
  useEffect(() => {
    if (voicePrefs.engine !== "kokoro" || kokoro.status !== "ready") return;
    const phrases = announceCalls.map(c => c.speak);
    kokoro.prewarm(phrases);
  }, [voicePrefs.engine, voicePrefs.kokoroVoice, voicePrefs.rate, kokoro.status, announceCalls]);

  const trackName = trackInfo?.name || activeTrace?.meta?.track || null;

  // Accumulate world positions into ~12 m bins to trace the real circuit.
  // Bumped ONLY when the set of bins actually changes (a new ~12 m bin, or a
  // teleport wiping them) — see recordedPath below for why that distinction
  // matters. Overwriting the bin the car is currently inside doesn't move the
  // outline, so it must not count.
  //
  // Like the lap recorder, this runs on the telemetry EDGE rather than on a
  // render: it is per-tick work whose only render-visible product is that bump,
  // which lands ~5×/s at racing speed rather than 30.
  const [pathVersion, setPathVersion] = useState(0);
  useEffect(() => subscribeTelemetry(() => {
    const { worldX, worldZ, lapDistance, lapPct } = getTelemetry();
    if (typeof worldX !== "number" || typeof worldZ !== "number") return; // no world data yet
    if (!isFinite(worldX) || !isFinite(worldZ)) return;
    const rec = trackPathRef.current;
    if (rec.lastX != null) {
      const jump = Math.hypot(worldX - rec.lastX, worldZ - rec.lastZ);
      if (jump > 800) rec.bins.clear(); // big teleport → new track / flashback → restart
    }
    rec.lastX = worldX; rec.lastZ = worldZ;
    const bin = { dist: lapDistance || 0, pct: lapPct || 0, x: worldX, z: worldZ };
    const before = rec.bins.size; // read AFTER any clear above, so a wipe counts
    rec.bins.set(Math.round((lapDistance || 0) / 12), bin);
    if (rec.bins.size !== before) setPathVersion(v => v + 1);
  }), []);

  // Keyed on the bin COUNT, not on worldX/worldZ: the car sends ~30 positions a
  // second but only crosses a new 12 m bin ~5×/s at racing speed, and this
  // rebuilds + sorts a ~400-entry array. Keying it on raw position re-sorted the
  // whole circuit every tick and — because the result is a new array identity —
  // also re-fired the map-save effect below 30×/s. The outline only ever changes
  // when a bin is added, which is exactly what pathVersion tracks.
  const recordedPath = useMemo(() => {
    const bins = trackPathRef.current.bins;
    if (bins.size < 20) return null;
    return [...bins.values()].sort((a, b) => a.dist - b.dist);
  }, [pathVersion]);

  // The circuit outline previously saved for this driver + track, loaded from
  // IndexedDB so the Live map can draw the full track the instant a known circuit
  // is identified — no waiting for a lap, no progressive redraw. Reloaded whenever
  // the driver or track changes.
  const [savedMapPath, setSavedMapPath] = useState(null);
  useEffect(() => {
    let cancelled = false;
    setSavedMapPath(null);
    if (!activeDriver || !trackInfo?.slug) return;
    lapStore.getTrackMap(activeDriver, trackInfo.slug).then(p => {
      if (!cancelled) setSavedMapPath(p);
    });
    return () => { cancelled = true; };
  }, [activeDriver, trackInfo?.slug, revision]);

  // The outline actually drawn: prefer the saved (complete, stable) path so the map
  // never redraws mid-lap. The live recordedPath only feeds the save below and is
  // the fallback for a never-driven track (draws progressively that first lap).
  const mapPath = savedMapPath || recordedPath;

  // Only a fresh finish can update the saved outline. Loading a profile,
  // retrying a history read or importing a session must leave it untouched.
  const lastMapped = useRef(null);
  useEffect(() => {
    if (!completedLap || completedLap === lastMapped.current) return;
    lastMapped.current = completedLap;
    if (completedLap.meta.driver !== activeDriver || completedLap.meta.track !== trackName ||
        !trackInfo?.slug || !recordedPath || recordedPath.length < 20) return;
    lapStore.putTrackMap(activeDriver, trackInfo.slug, trackName, recordedPath);
    setSavedMapPath(recordedPath);
  }, [completedLap, activeDriver, trackInfo?.slug, trackName, recordedPath]);

  // Export a clean, shareable strategy map as a PNG: track outline + the
  // currently-selected colour-coded zones (honouring the live legend toggles) + a
  // colour legend, on a dark background. Renders via the exportMapImage canvas
  // pipeline so the export matches the on-screen map styling.
  // Reads mapPath — the outline actually on screen (saved circuit, else the live
  // recording) — so the export always matches what the Live map shows.
  const exportTrackMapPng = () => {
    if (!mapPath || mapPath.length < 20) return;
    const { segs, outline } = buildTrackMapGeometry(mapPath, zones, 240, 240, liveCues);
    exportMapImage({ segs, outline, filters: liveCues, legend: LIVE_LEGEND, name: trackName || "live", format: "png" });
  };

  // Comparison lap for the Compare screen — defaults to the live lap; can also be
  // any lap driven this session. (The id state itself is declared further up,
  // beside the coached-lap selection that shares it.)
  const comparisonLap = useMemo(
    () => comparisonLapId === "live" ? currentLap : (storedLaps.find(s => s.id === comparisonLapId) || null),
    [comparisonLapId, currentLap, storedLaps]);
  // Return the Analytics "Driven Lap" selector to the live lap whenever the session
  // resets (button / track / session-type change), so it isn't left pointing at a
  // previous session's lap that's no longer in the now session-scoped list.
  useEffect(() => { setComparisonLapId("live"); }, [sessionId]);

  // The two sample arrays the Analytics panels read, and the lap length derived
  // from them — memoised on the selected lap and reference, the only things they
  // depend on (they used to be computed inline in the JSX). Both arrays are
  // sorted by `dist`, so the length is simply the last element.
  const compareSamples = useMemo(() => comparisonLap?.samples || [], [comparisonLap]);
  const referenceSamples = useMemo(() => activeTrace?.samples || [], [activeTrace]);
  const lapLenFromSamples = useMemo(() => {
    const lastOf = (a) => (a.length ? (a[a.length - 1].dist || 0) : 0);
    return Math.max(lastOf(compareSamples), lastOf(referenceSamples));
  }, [compareSamples, referenceSamples]);
  // The live fallback is only reached when NEITHER lap carries samples. It wants a
  // track length, which telemetry only carries implicitly as lapDistance / lapPct
  // — so it reads the store's latched version of exactly that ratio rather than
  // recomputing it from a raw snapshot, which would have put this memo, and with
  // it the whole hub, back on the telemetry tick for a value that is constant per
  // circuit. See nextTrackLen in lib/telemetryStore.js.
  const lapLen = useMemo(
    () => lapLenFromSamples || telId.trackLenM,
    [lapLenFromSamples, telId.trackLenM]);

  // Lap number the Live screen shows for the lap in progress: the highest lap
  // number already recorded in THIS session, plus one. Was an inline reduce over
  // the driver's entire uncapped history on every render — 500 laps is 15,000
  // iterations a second for a number that changes once a lap.
  // Both of these were array literals written inline in the Analytics JSX, so
  // every render handed the screen a new identity and defeated any memo keyed on
  // them downstream.
  const referenceSources = useMemo(() => [...refTraces, ...sessionLaps], [refTraces, sessionLaps]);
  const sectorDists = useMemo(() => activeTrace?.meta?.sectors || EMPTY_ARR, [activeTrace]);

  // One labeler the coach uses everywhere a track distance would otherwise be
  // read out: corner/zone name inside a named zone, else the sector. Bound to the
  // active zones + the trace's sector boundaries (meta.sectors) when present.
  // Real-world corners for the active circuit (live track id, else the reference
  // trace's track name), numbered from the real start/finish. Drives the labeler,
  // the timeline ticks and the track-map markers; empty for unknown tracks →
  // callers fall back to zones.
  const trackCorners = useTrackCorners(trackInfo?.slug || trackName);
  const trackLabeler = useMemo(
    () => makeTrackLabeler({ zones, sectors: activeTrace?.meta?.sectors, corners: trackCorners }),
    [zones, activeTrace, trackCorners]
  );


  // The selector is shared with Analytics, which happily lists laps the coach
  // cannot work with — an invalidated lap is still worth overlaying as a trace,
  // but it can never be coached (isRankable). Rather than quietly analysing a
  // different lap than the one named in the dropdown, say so.
  const coachLapNotice = useMemo(() => {
    if (comparisonLapId === "live") return null;
    if (trackLaps.some((l) => l.id === comparisonLapId)) return null;
    const sel = sessionLaps.find((l) => l.id === comparisonLapId);
    if (!sel) return null;
    return sel.invalid
      ? "That lap was invalidated in-game (track limits), so it can't be coached — showing your latest lap instead."
      : "That lap has no usable time or telemetry, so it can't be coached — showing your latest lap instead.";
  }, [comparisonLapId, trackLaps, sessionLaps]);

  // Is a lap and the loaded reference even the same experiment? Track, dry/wet
  // conditions, session type and tyre compound all have to line up before a
  // channel-by-channel comparison means anything (see lib/coach/refMatch.js) —
  // analysing a wet race lap on Inters against a dry qualifying lap on Softs
  // produced confident advice about deltas the driver could do nothing about.
  // Each rule fails open on missing tags, so untagged history still gets coached.
  //
  // TWO verdicts, deliberately: the LIVE one is about the car on track RIGHT NOW,
  // the COACH one about whichever lap is on the Coach Log. They must not be merged,
  // since the live verdict also silences the real-time calls (below). Reviewing a
  // wet lap from earlier in the session must never mute the calls for the dry lap
  // in progress.
  //
  // The live side reads the compound and game mode straight off the telemetry
  // snapshot rather than off the newest STORED lap. Two reasons:
  //   • It's fresher — a stop for a different compound is seen on the out-lap
  //     instead of a lap later, which is when the calls are most wrong.
  //   • It's honest when nobody is driving. Reloading a saved session leaves the
  //     newest stored lap sitting at the end of last night's race, so picking a
  //     QUALIFYING reference to review a qualifying lap announced "corner calls
  //     muted" against a race lap the driver hadn't asked about. Idle, every field
  //     below is null, every rule fails open, and only a wrong-circuit reference
  //     can still flag — which is exactly what should flag with no lap running.
  // (liveProfileLap — the live car's profile — is declared further up, just above
  // the reference.)

  const liveRefMatch = useMemo(
    () => matchReference(liveProfileLap, activeTrace, { drivenTrack: drivenTrackName }),
    [liveProfileLap, activeTrace, drivenTrackName]);
  const liveRefMismatch = liveRefMatch && !liveRefMatch.ok ? liveRefMatch : null;

  const refMatch = useMemo(
    () => matchReference(coachLap, activeTrace, { drivenTrack: drivenTrackName }),
    [coachLap, activeTrace, drivenTrackName]);
  const refMismatch = refMatch && !refMatch.ok ? refMatch : null;

  // The LIVE verdict gates the REAL-TIME call engine. Every brake / lift-and-coast
  // / ERS zone is derived from the reference's own channels (deriveZonesFromTrace),
  // so an incomparable reference doesn't just skew the between-lap analysis — it
  // puts a dry-line braking point in the driver's ear while they're on Inters in
  // the wet. Zones stay derived (the Live map and the Analytics overlays still draw
  // the reference they belong to); it's the CALLS that fall silent, and the Live
  // screen says why so the silence doesn't read as a fault.
  const liveCalls = useMemo(
    () => (liveRefMismatch ? [] : announceCalls),
    [liveRefMismatch, announceCalls]);
  // The FFB tab's Brake Marker taps the wheel at the same brake points the radio
  // calls, and falls silent with them: no reference, or one the coach won't use,
  // sends an empty list. At the brake point itself, not the call's lead — a tap
  // in the hands takes no time to say. (The engine sanitises and sorts.)
  const brakeMarks = useMemo(
    () => liveCalls.filter(c => c.type === "brake").map(c => c.atPct),
    [liveCalls]);
  useEffect(() => { pushBrakeMarks(brakeMarks); }, [brakeMarks]);
  // Identity of the call set `announcedRef`'s fired-set belongs to. Kept here so
  // the announcement effect can clear the set in the SAME run that fires calls,
  // rather than in a later effect that re-armed what had just fired.
  const announcedCallsRef = useRef(liveCalls);

  // Aggregate window for inputs that don't cite lap numbers (evidence, trends,
  // structured log) — the most recent laps on this track that are COMPARABLE with
  // the lap just completed: same session bucket, and for a race, the same tyre
  // compound. Pooling a quali lap with a race lap on hards made every average and
  // trend meaningless; this window only ever holds like-for-like laps.
  //
  // Sharing a bucket isn't enough on its own: out-laps, in-laps and traffic laps
  // pass every bucket test and then poison every cross-lap average, so the set is
  // also pace-gated (lib/lapBuckets.js). `coachingSet.dropped` carries what was
  // excluded and why, which the Coach Log shows — the driver should be able to see
  // exactly which laps produced the advice.
  //
  // Anchored on the lap being ANALYSED, not on the newest one: reviewing lap 4
  // should read as it did at the end of lap 4, so the window ends there and laps
  // driven afterwards are not folded into its "recurring" patterns.
  const coachingSet = useMemo(
    () => buildCoachingSet(trackLaps, coachLap, COACH_LAP_WINDOW),
    [trackLaps, coachLap]);
  const coachableLaps = coachingSet.laps;

  // What that window represents ("Race · Medium", "Qualifying") — shown on the
  // Coach Log so the driver can see which laps the advice was drawn from.
  const coachBucket = useMemo(
    () => (coachLap ? lapBucket(coachLap) : null),
    [coachLap]);

  // Pace per bucket across ALL of this circuit's laps — the qualifying-vs-race
  // read that replaced the setup-direction guesses. Spans every bucket (not just
  // the active one) since its whole point is the comparison between them.
  const paceBuckets = useMemo(
    () => buildPaceBuckets(trackLaps, { activeKey: coachBucket?.key || null }),
    [trackLaps, coachBucket]);

  // Both of the below analyse `coachLap` explicitly rather than "the last lap in
  // the window" — with a pinned lap those are the same thing, but naming the lap
  // means a change to the window's ordering can never silently re-point them.
  // They share ONE analysis: the prose evidence and the structured log used to
  // each run analyzeLap on identical inputs.
  const coachAnalysis = useMemo(() => {
    if (!activeTrace || refMismatch || !coachLap?.samples) return null;
    return analyzeLap(coachLap.samples, activeTrace.samples, { labelAt: trackLabeler });
  }, [coachLap, activeTrace, trackLabeler, refMismatch]);
  const lapEvidence = useMemo(() => {
    if (!coachAnalysis) return null;
    const refLapTime = activeTrace.lapTime ?? activeTrace.meta?.lapTime ?? null;
    return buildLapEvidence(coachLap.samples, activeTrace.samples,
      { analysis: coachAnalysis, userLapTime: coachLap.lapTime, refLapTime });
  }, [coachAnalysis, coachLap, activeTrace]);

  // Structured per-channel breakdown for the Coach Log screen — the lap under
  // analysis vs the reference, with the real time-on-table distributed across
  // channels. Recomputed only on lap finish / lap selection / reference change
  // (cheap), like the evidence above. Null until there's a completed lap + a
  // reference, and while the reference isn't comparable with the lap analysed
  // (the screen shows the notice).
  const coachLog = useMemo(() => {
    if (!coachAnalysis) return null;
    const refLapTime = activeTrace.lapTime ?? activeTrace.meta?.lapTime ?? null;
    return buildCoachLog(coachLap, activeTrace.samples, refLapTime,
      { analysis: coachAnalysis, lapsAnalysed: coachableLaps.length });
  }, [coachAnalysis, coachLap, coachableLaps, activeTrace]);

  // Cross-lap trends (recurring corner issues on this track), scoped to the
  // current circuit. Recomputed only when a lap completes or the reference changes.
  const sessionTrends = useMemo(() => {
    if (coachableLaps.length < 2) return null;
    // An incomparable reference (wrong track, wrong conditions, wrong compound…)
    // must not seed the "vs reference" trend lines — pass no reference on a
    // mismatch so trends stay pure like-for-like self-consistency.
    const ref = refMismatch ? null : (activeTrace?.samples || null);
    return buildTrends(coachableLaps, ref, { labelAt: trackLabeler });
  }, [coachableLaps, activeTrace, trackLabeler, refMismatch]);

  // LLM
  const { askLap, lastAdvice, asking } = useLLM(llmConfig);

  // Is the AI between-lap coach active right now? Insights always generate as
  // long as the LLM backend is actually reachable (live health probe); the
  // real-time call engine runs regardless of this.
  const aiActive = llmOnline;

  // ── Telemetry (in-process native core) ────────────────────────────────────
  // The native core owns the single UDP listener and is always running, so there's
  // no connect/disconnect: we just subscribe to its Tauri events. `wsConnected`
  // now means "the game is actively sending packets"; a fresh drive session id is
  // minted on each rising edge (as the old WebSocket onopen used to do).
  // The snapshot goes to the telemetry store, NOT to state on this component:
  // publishing it does not re-render the hub, so a UDP packet now only reaches the
  // pieces that subscribed to it. "receiving" is still hub state — it is an edge,
  // and the Shell's UDP pill reads it.
  useTelemetry({
    onSnapshot: publishTelemetry,
    onReceivingChange: setWsConnected,
    onStatus: setCoreStatus,
  });

  // Drive-session identity is minted from the GAME's per-session UID (in every UDP
  // header), but ONLY to open a panel that has none yet. A new UID deliberately does
  // NOT re-scope the panel: restarting a session in-game (the normal way to run
  // repeated qualy/practice stints on the same circuit) would otherwise drop every
  // lap driven so far. The panel therefore persists across session restarts and is
  // only cleared by a different circuit (the auto-reset effect above) or the manual
  // "Reset Session Laps" button — both of which mint their own id.
  useEffect(() => {
    const uid = telId.sessionUid;
    if (uid && uid !== "0") setSessionId(prev => prev || `s-${uid}`);
  }, [telId.sessionUid]);

  // Push a UDP-port change to the native core; it rebinds its listener live.
  useEffect(() => { coreInvoke("set_udp_port", { port: udpPort }); }, [udpPort]);

  // Warm the split-out screen chunks once the app is idle. Splitting them is about
  // what LAUNCH has to parse before the first screen paints; it is not an argument
  // for making the driver wait on a disk read when they change tab. Pulling them in
  // after first paint keeps both: nothing blocks the launch, and by the time anyone
  // reaches for a tab its chunk is already in the module cache, so the Suspense
  // fallback above is never actually seen.
  //
  // requestIdleCallback yields to real work, which is the point — but it also may
  // not fire at all on a page that never goes idle, so the timeout bounds it. These
  // are local files; nothing here needs the network. The Trace Calibrator is
  // deliberately NOT in this list: it is reached from one button in Settings and
  // most sessions never open it, so it is the one chunk worth loading on demand.
  useEffect(() => {
    const warm = () => { for (const load of chunkLoaders) load().catch(() => {}); };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(warm, { timeout: 4000 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(warm, 1500);
    return () => clearTimeout(id);
  }, []);

  // Native force-feedback engine (device control, live gauges, tuning + profiles).
  const ffb = useFfbEngine();

  // ── Load trace JSON ─────────────────────────────────────────────────────
  const loadTrace = async (file) => {
    let text;
    // Reads through readPickedText so a file Android reports as 0 bytes gets the
    // message that actually fixes it rather than "could not parse".
    try { text = await readPickedText(file); }
    catch (err) { alert(err.message); return; }

    try {
      const json = parseTrace(text);
      const id = crypto.randomUUID(); // UUID, not Date.now(): importing several traces at once would collide on ms
      setRefTraces(prev => [...prev, { ...json, id }]);
      setActiveTraceId(id);
    } catch (error) { alert(error.message || "Could not load the trace."); }
  };

  const removeTrace = id => {
    const trace = refTraces.find(t => t.id === id);
    setRefTraces(prev => prev.filter(t=>t.id!==id));
    if (activeTraceId===id) setActiveTraceId(null);
    // A downloaded reference is persisted, so removing it from the list has to
    // remove it from storage too — otherwise it reappears on the next launch.
    if (trace?.source === "leaderboard") lapStore.deleteRefTrace(id);
  };

  // ── Save / load a whole session of laps ──────────────────────────────────
  // Save writes every lap currently in the Session Laps panel to one file. Load
  // reads such a file back and drops it INTO the panel for review: the laps are
  // re-tagged with a fresh session id (which becomes the active one) so the panel
  // shows exactly the loaded race, and a fresh lap id each so they never clobber
  // an existing lap. In-memory only — reviewing a saved session doesn't touch the
  // driver's persisted history; the file stays the durable copy.
  // A failed write now throws (saveJson) rather than looking like a cancel —
  // say so, the way a failed load already does.
  const exportLapSafe = useCallback((lap, opts) =>
    exportLapToFile(lap, opts).catch((e) => alert(e.message)), []);
  const saveSession = async () => {
    try {
      await exportSessionToFile(sessionLaps, {
        driver: activeDriver, track: trackName, sessionType: sessionTypeLabel,
      });
    } catch (e) { alert(e.message); }
  };
  const loadSession = async (file) => {
    let text;
    try { text = await readPickedText(file); }
    catch (err) { alert(err.message); return; }

    let laps;
    try { laps = parseSessionLaps(text); }
    catch (err) { alert(err.message || "Could not load the session file."); return; }
    const newSid = `loaded-${Date.now()}`;
    const retagged = laps.map(l => ({
      ...l,
      id: `lap-${crypto.randomUUID()}`,
      archived: false,
      meta: { ...(l.meta || {}), driver: activeDriver || "You", sessionId: newSid },
    }));
    loadSessionLaps(retagged);
    setSessionId(newSid);       // scope the panel to the loaded session
    setActiveTraceId(null);     // the old reference belonged to a different drive
  };

  // ── Adopt a leaderboard entry as the active reference ────────────────────
  // Two kinds of entry reach this. A LOCAL one (the board's own-laps preview)
  // already carries its lap, which is in storedLaps and therefore already
  // resolvable as a reference — pointing activeTraceId at it is the whole job.
  // A REMOTE one carries only a trace path and has to be fetched first; that
  // branch arrives with the download path.
  //
  // Either way the driver lands on Analytics, because a reference they can't see
  // applied is indistinguishable from a button that did nothing.
  const adoptLeaderboardEntry = useCallback(async (entry) => {
    if (!entry) return;

    // Local: the lap is already in storedLaps, so it already resolves as a
    // reference. Pointing activeTraceId at it is the whole job.
    if (entry.lap?.id) {
      setActiveTraceId(entry.lap.id);
      setTab("compare");
      return;
    }

    // Remote: already downloaded once? Re-use it rather than fetching again —
    // this is what makes a saved reference work with no network at all. But only
    // while it is still THAT driver's lap: the cache is keyed per board entry,
    // and an entry is replaced whenever its driver improves, so a copy saved
    // last week can be a lap the board no longer holds. The row's own time says
    // which lap it is now; a mismatch re-downloads, and a download that fails
    // (offline at the track) still falls back to the copy we have.
    const cachedId = `${activeDriver}::${entry.boardId}::${entry.driverId}`;
    const cached = refTraces.find(t => t.id === cachedId);
    const adoptCached = () => { setActiveTraceId(cachedId); setTab("compare"); };
    if (cached) {
      const cachedMs = Math.round(((cached.meta?.lapTime ?? cached.lapTime) || 0) * 1000);
      const stale = cachedMs > 0 && entry.lapTimeMs > 0 && Math.abs(cachedMs - entry.lapTimeMs) > 1;
      if (!stale || !entry.tracePath) return adoptCached();
    }

    if (!entry.tracePath) return;
    const json = await fetchTrace(entry.tracePath);

    // traceToReference sanitises the samples. Not optional: this is third-party
    // data heading for the coaching engine and the zone derivation that drives
    // the voice calls.
    const trace = json ? traceToReference(json, { entry, boardId: entry.boardId }) : null;
    if (!trace) { if (cached) adoptCached(); return; }

    // Persisted so it survives a restart — a reference pulled today has to still
    // be there for an offline race weekend.
    const key = await lapStore.putRefTrace(activeDriver, {
      boardId: entry.boardId, entryId: entry.driverId,
      displayName: entry.displayName, lapTime: entry.lapTimeMs / 1000, trace,
    });
    const id = key || crypto.randomUUID();
    setRefTraces(prev => [{ ...trace, id }, ...prev.filter(t => t.id !== id)]);
    setActiveTraceId(id);
    setTab("compare");
  }, [activeDriver, refTraces]);

  // ── Publish a lap to its board ───────────────────────────────────────────
  // The lap awaiting confirmation; non-null while the publish dialog is open.
  const [pendingPublish, setPendingPublish] = useState(null);
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState(null);

  const requestPublish = useCallback((lap) => {
    setPublishResult(null);
    setPendingPublish(lap);
  }, []);

  const confirmPublish = useCallback(async () => {
    const lap = pendingPublish;
    if (!lap) return;
    setPublishing(true);
    // `enabled` is what makes the Settings switch binding here too: without it
    // submitLap's own gate defaulted open, so a publish still signed up an
    // account and uploaded with the feature turned off.
    const res = await submitLap(lap, {
      displayName: activeDriverObj?.name || activeDriver,
      team: activeDriverObj?.team || null,
      enabled: leaderboardEnabled,
    });
    setPublishing(false);
    setPublishResult(res);
  }, [pendingPublish, activeDriver, activeDriverObj, leaderboardEnabled]);

  // ── Real-time call engine (lead-time aware) ──────────────────────────────
  // Each enabled call fires once per lap, `leadSeconds` of track ahead of its action
  // point. Seconds → lap-fraction uses current speed and the lap length, so the lead
  // is the same slice of TIME whether the mark is at the end of a straight or in a
  // slow corner. At leadSeconds = 0 the cue starts on the mark itself.
  //
  // Runs on the telemetry edge rather than on a render, for the same reason as the
  // lap recorder: firing a cue is per-tick work that renders nothing. Everything it
  // reads that ISN'T telemetry therefore has to come through a ref — a dep array
  // can't deliver it to a callback installed once. The ordering inside is unchanged,
  // which matters for the fired-set bookkeeping below.
  const callInputsRef = useRef(null);
  callInputsRef.current = { audioOn, liveCalls, liveCues, leadSeconds, speak, beep };

  useEffect(() => subscribeTelemetry(() => {
    const { audioOn, liveCalls, liveCues, leadSeconds, speak, beep } = callInputsRef.current;
    const tel = getTelemetry();
    const a = announcedRef.current;
    // Swapping the reference mid-lap re-derives the zone keys (z1…zN), which
    // collide with the stale fired-set and would suppress the new calls for the
    // rest of the lap. The clear has to happen BEFORE the firing loop below: as
    // a separate effect declared after this one it ran second, so a call the
    // loop had just fired for a newly-keyed zone was re-armed by the wipe and
    // beeped again on the next tick. Deliberately before the `audioOn` return —
    // this is fire-once bookkeeping and must stay in step while muted.
    if (announcedCallsRef.current !== liveCalls) {
      announcedCallsRef.current = liveCalls;
      a.set.clear();
    }
    if (!audioOn) return;
    // New lap (lapPct wrapped back to ~0) → let every call fire again.
    if (tel.lapPct < a.lastPct - 0.5) a.set.clear();
    // Smaller backward jump = a flashback within the lap: re-arm only the calls
    // whose mark is now ahead again (already-passed calls must not instantly refire).
    // The game also SAYS when it flashed back (Event packet → tel.flashbacks), which
    // catches a rewind too short for the 2% heuristic to see — one corner back is
    // often less than that, and its call stayed silent on the retry.
    else if (tel.lapPct < a.lastPct - 0.02
             || (typeof tel.flashbacks === "number" && tel.flashbacks > (a.lastFlashbacks ?? tel.flashbacks))) {
      for (const call of liveCalls) if (tel.lapPct < call.atPct) a.set.delete(call.key);
    }
    a.lastPct = tel.lapPct;
    if (typeof tel.flashbacks === "number") a.lastFlashbacks = tel.flashbacks;

    // Only fire cues when the car is genuinely driving on track. Paused, in the
    // garage, or in the pit lane, the game resets/freezes lap distance — which
    // would otherwise replay cues as the mark sweeps back past its trigger. The
    // re-arm bookkeeping above still runs, so the next real lap fires cleanly.
    // (gamePaused is undefined on older cores/idle telemetry — treated as "not
    // paused" so behaviour is unchanged until the Rust snapshot ships it.)
    const driving = !tel.gamePaused &&
      tel.driverStatus !== 0 &&                       // 0 = in garage
      (tel.pitStatus == null || tel.pitStatus === 0); // != 0 = pit lane / pit area
    if (!driving) return;

    // Track length (m) from live telemetry, so lead seconds → distance.
    const trackLen = tel.trackLength > 0 ? tel.trackLength
      : (tel.lapPct > 0.002 && tel.lapDistance > 0) ? tel.lapDistance / tel.lapPct : lastTrackLenRef.current;
    if (trackLen > 500) lastTrackLenRef.current = trackLen;
    const leadDist = Math.max(0, tel.speed / 3.6) * leadSeconds;       // m ahead
    const leadPct  = clamp(leadDist / trackLen, 0, 0.25);              // lap fraction

    for (const call of liveCalls) {
      if (!liveCues[call.toggleKey]) continue;
      if (a.set.has(call.key)) continue;
      const trig = call.atPct - leadPct;
      // Fire once we're within lead distance of the mark. When the trigger wraps
      // before the start/finish line, fire near the end of the previous lap.
      const due = trig >= 0 ? tel.lapPct >= trig : tel.lapPct >= trig + 1;
      if (!due) continue;
      a.set.add(call.key);
      const [f,d,t] = call.beep;
      beep(f, d, t);
      speak(call.speak, call.type === "ers" ? "normal" : "urgent");
    }
  }), []);

  // ── "That's your best — publish it?" ─────────────────────────────────────
  // Offers to publish when a freshly-recorded lap is both publishable AND the
  // driver's own fastest for its board. Both tests are PURELY LOCAL, so the
  // prompt costs no network call and works offline — the upload only happens if
  // the driver clicks, and only then is an account minted.
  //
  // Deliberately narrow. It fires on a personal best for a board, not on every
  // good lap, because an offer to do something outward-facing that appears too
  // often stops being an offer and becomes noise you learn to dismiss.
  const [publishPrompt, setPublishPrompt] = useState(null);
  const promptedRef = useRef(new Set());

  useEffect(() => {
    if (!leaderboardEnabled || !storedLaps.length) return;
    const lap = storedLaps[storedLaps.length - 1];
    if (!lap || promptedRef.current.has(lap.id)) return;
    promptedRef.current.add(lap.id);

    // Only offer a lap that's actually fresh — re-enabling the leaderboard
    // re-evaluates the newest stored lap, which could be days old.
    if (Date.now() - lap.recordedAt > 60000) return;

    if (!eligibility(lap).ok) return;
    const { boardId } = boardIdForLap(lap);
    // Fastest of this driver's own laps on the same board?
    const isBest = !storedLaps.some((l) =>
      l.id !== lap.id && !l.archived && l.lapTime > 0 && l.lapTime < lap.lapTime
      && !isDemoLap(l) && isRankable(l) && boardIdForLap(l).boardId === boardId);
    if (isBest) setPublishPrompt(lap);
  }, [storedLaps, leaderboardEnabled]);

  // ── AI between-lap coach: one improvement tip when a lap completes ───────
  // Fires once per freshly-completed lap (at the start/finish line), grounded in
  // the just-finished lap vs the reference. The real-time engine owns in-corner
  // calls; this never speaks mid-corner, so the two no longer compete.
  const lastSummarisedLap = useRef(null);
  useEffect(() => {
    if (!aiActive || !activeTrace || !coachLap) return;
    // While the Coach Log is pinned to an earlier lap, every analysis input on
    // screen (evidence, trends, pace) describes THAT lap. Auto-debriefing the newly
    // completed one would send the pinned lap's evidence under the new lap's name,
    // so auto-debriefs pause while pinned and the driver drives the debrief from
    // the screen's own button. The real-time calls are unaffected either way.
    if (coachLapPinned) return;
    const lap = coachLap;
    if (lastSummarisedLap.current === lap.id) return;
    // Skip a stale lap (e.g. one finished before the AI was switched on).
    if (Date.now() - lap.recordedAt > 20000) { lastSummarisedLap.current = lap.id; return; }
    lastSummarisedLap.current = lap.id;
    if (!lapEvidence) return;
    (async () => {
      // The debrief sees the lap's evidence, the per-bucket pace picture and the
      // cross-lap trends: so it can say "that's your race pace on mediums" instead
      // of comparing the lap against a pool of unrelated qualifying runs, and can
      // tell a one-off mistake apart from the corner the driver gets wrong every lap.
      const tip = await askLap(lapEvidence, activeTrace.meta, {
        pace: buildPaceBlock(paceBuckets),
        bucket: coachBucket?.label || null,
        trends: sessionTrends,
        lapId: lap.id,
      });
      if (tip && focusAudioOn) speak(tip, "low");
    })();
  }, [coachLap, coachLapPinned, aiActive, activeTrace, lapEvidence, focusAudioOn, paceBuckets, coachBucket, sessionTrends, askLap, speak]);

  // The Coach Log's "Ask the coach" button: the same debrief, for whichever lap is
  // being reviewed. Manual rather than automatic because selecting a lap should
  // cost nothing — clicking through a stint would otherwise be one OpenRouter call
  // per click — and because the auto path deliberately skips laps older than 20s.
  const askCoachForLap = useCallback(async () => {
    if (!lapEvidence || !activeTrace || !coachLap) return;
    await askLap(lapEvidence, activeTrace.meta, {
      pace: buildPaceBlock(paceBuckets),
      bucket: coachBucket?.label || null,
      trends: sessionTrends,
      lapId: coachLap.id,
    });
  }, [askLap, lapEvidence, activeTrace, coachLap, paceBuckets, coachBucket, sessionTrends]);

  // Open the Car Setup modal for a lap/trace (Dashboard, Live, Analytics).
  // useCallback: this is handed to the memo'd LapRow as `onOpenSetup`, so a fresh
  // arrow every render would change the prop on every telemetry tick and undo the
  // memo for every row in the session log.
  const openSetupForLap = useCallback((lap) => setCarSetup({
    track: lap?.meta?.track || trackName || "—",
    time: lap?.lapTime ? fmtTime(lap.lapTime) : (lap?.meta?.lapTime ? fmtTime(lap.meta.lapTime) : ""),
    date: lap?.recordedAt ? new Date(lap.recordedAt).toLocaleDateString(undefined,{month:"short",day:"numeric"}) : "",
    color: activeDriverObj?.color || "#3671C6", setup: lap?.setup || null,
  }), [trackName, activeDriverObj?.color]);

  // The track-map legend chips, memoised on the one thing they depend on: which
  // cues are toggled on.
  const legendChips = useMemo(
    () => LIVE_LEGEND.map(([color, label, key]) => ({ color, label,
      on: liveCues[key] !== false,
      onToggle: () => setLiveCues(f => ({ ...f, [key]: !f[key] })) })),
    [liveCues]);

  return (
    <Shell
      tab={tab} onTab={setTab} onSettings={()=>setTab("setup")}
      wsConnected={wsConnected}
      llmConnected={!isAndroid && llmOnline}
      ffbConnected={!isAndroid && ffb.connected}
      activeDriver={activeDriver} driverColor={activeDriverObj?.color || "#3671C6"} driverCount={drivers.length}
      onDriverChip={()=>setSwitchDriverOpen(true)}
    >
      {/* One Suspense for the tab screens, since only ever one of them is
          mounted. The overlays below get their own (see there).

          The boundary sits INSIDE Shell so a screen that throws leaves the nav
          and the driver chip alive — the driver can walk to another tab instead
          of losing the window. `resetKey={tab}` is what stops it being
          permanently broken: without it a screen that threw once would still be
          showing the crash panel after navigating away and back. */}
      <ErrorBoundary
        resetKey={tab}
        fallback={(error, retry) => (
          <CrashPanel
            title="This screen hit a problem"
            detail="The rest of the app is still running — pick another tab to carry on, or try this one again."
            error={error}
            actions={[{ label: "Try again", primary: true, onClick: retry }]}
          />
        )}
      >
      <Suspense fallback={<ScreenFallback />}>
      {/* ── DASHBOARD (full-bleed redesigned screen) ── */}
      {tab==="dashboard" && (
        <DashboardScreen
          driver={activeDriverObj}
          avatar={activeDriverObj ? avatars[activeDriverObj.name] : null}
          update={appUpdate}
          laps={storedLaps}
          driverCount={drivers.length}
          units={units}
          activeSkin={activeSkin}
          onEnterCockpit={()=>setTab("live")}
          onSwitchDriver={()=>setSwitchDriverOpen(true)}
          onSelectLap={(id)=>{ setComparisonLapId(id); setTab("compare"); }}
          onOpenSetup={openSetupForLap}
          onDeleteLap={deleteLap}
          liveTrackSlug={trackInfo?.slug || null}
          leaderboardEnabled={leaderboardEnabled}
          onOpenBoard={()=>setTab("board")}
        />
      )}

      {/* ── LIVE (full-bleed redesigned screen) ──
          Takes the LIVE reference verdict: this screen is about the lap being
          driven, and its notice explains why the real-time calls are silent.
          Never the Coach Log's verdict, which follows the lap being reviewed. */}
      {tab==="live" && (
        <LiveTelemetry>{(tel) => (
        <LiveScreen
          tel={tel} units={units}
          trackName={trackName}
          sessionLabel={sessionTypeLabel}
          liveLapNumber={liveLapNumber}
          laps={storedLaps} sessionId={sessionId} liveMini={readLiveMini()} demoMode={fakeMode}
          activeTrace={activeTrace} lastAdvice={lastAdvice} refMismatch={liveRefMismatch}
          audioOn={audioOn} onToggleAudio={()=>setAudioOn(a=>!a)}
          focusAudioOn={focusAudioOn} onToggleFocusAudio={()=>setFocusAudioOn(a=>!a)}
          onOpenSetup={openSetupForLap} onResetSessionLaps={resetSessionLaps}
          onSaveSession={saveSession} onLoadSession={loadSession}
          onSaveMap={mapPath && mapPath.length >= 20 ? exportTrackMapPng : null}
          legendChips={legendChips}
          leadSeconds={leadSeconds} onLeadSeconds={setLeadSeconds} leadRange={CALL_LEAD}
          mapSlot={<TrackMap telemetry={tel} zones={zones} recordedPath={mapPath}
            filters={liveCues} corners={trackCorners} W={1000} H={720} fill />}
        />
        )}</LiveTelemetry>
      )}

      {/* ── ANALYTICS (full-bleed redesigned screen) ── */}
      {tab==="compare" && (() => {
        const comparisonLabel = comparisonLapId==="live" ? "Live lap" : (comparisonLap ? lapSourceLabel(comparisonLap) : "—");
        const referenceLabel  = activeTrace ? lapSourceLabel(activeTrace) : "ref";
        return (
        <AnalyticsScreen
          trackName={trackName} sessionLabel={sessionTypeLabel} demoMode={fakeMode}
          laps={sessionLaps} comparisonLap={comparisonLap}
          referenceSources={referenceSources}
          referenceId={activeTraceId} onSelectReference={setActiveTraceId}
          comparisonSources={sessionLaps}
          comparisonId={comparisonLapId} onSelectComparison={setComparisonLapId}
          onLoadTrace={loadTrace} onRemoveTrace={removeTrace}
          onDeleteLap={deleteLap} onExportLap={exportLapSafe}
          onPublishLap={leaderboardEnabled ? requestPublish : undefined}
          labelFor={lapSourceLabel} onOpenSetup={openSetupForLap}
          tracesSlot={<TelemetryStudio compareSamples={compareSamples} referenceSamples={referenceSamples} lapLength={lapLen}
            compareLapTime={comparisonLap?.lapTime ?? null}
            referenceLapTime={activeTrace?.lapTime ?? activeTrace?.meta?.lapTime ?? null}
            zones={zones} sectorDists={sectorDists} units={units} tempUnits={tempUnits} corners={trackCorners}
            visibleTraces={visibleTraces} onToggleTrace={toggleTrace}
            playing={anaPlaying} onSetPlaying={setAnaPlaying} />}
          linesSlot={<DrivingLinesView referenceLap={activeTrace} comparisonLap={comparisonLap}
            referenceLabel={referenceLabel} comparisonLabel={comparisonLabel}
            trackName={trackName} trackSlug={trackInfo?.slug || null}
            zones={zones} corners={trackCorners} lapLength={lapLen}
            playing={anaPlaying} onSetPlaying={setAnaPlaying} />}
        />
        );
      })()}

      {/* ── SETTINGS (full-bleed redesigned screen) ── */}
      {tab==="setup" && (
        <SettingsScreen
          openRouterKey={openRouterKey} setOpenRouterKey={setOpenRouterKey}
          openRouterModel={openRouterModel} setOpenRouterModel={setOpenRouterModel}
          wsConnected={wsConnected} coreStatus={coreStatus}
          udpPort={udpPort} setUdpPort={setUdpPort}
          fakeMode={fakeMode} setFakeMode={setFakeMode}
          units={units} setUnits={setUnits}
          tempUnits={tempUnits} setTempUnits={setTempUnits}
          activeSkin={activeSkin} setActiveSkin={setActiveSkin}
          voicePrefs={voicePrefs} setVoicePrefs={setVoicePrefs} kokoro={kokoro} nativeTts={nativeTts} onTestVoice={preview}
          drivers={drivers} activeDriver={activeDriver} onSignDriver={signDriver}
          avatars={avatars} onDeleteDriver={deleteDriver} onEditDriver={editDriver}
          onExportProfile={exportProfile} onImportProfile={importProfile}
          onOpenCalibrator={onOpenCalibrator}
          leaderboardEnabled={leaderboardEnabled} setLeaderboardEnabled={setLeaderboardEnabled}
          driverProfile={activeDriverObj}
        />
      )}


      {/* ── COACH LOG (full-bleed redesigned screen) ──
          The lap selector is the SAME state as the Analytics "Driven Lap" one, so
          a lap picked on either screen is the lap both are showing. The debrief
          text is only passed through when it was generated for the lap on screen
          (lastAdvice.lapId) — advice about a lap you aren't looking at is worse
          than none. */}
      {tab==="coach" && (() => {
        const forThisLap = lastAdvice && lastAdvice.lap && !lastAdvice.error
          && (lastAdvice.lapId == null || lastAdvice.lapId === coachLap?.id);
        // A failed debrief for the lap on screen is shown too, beside the button
        // that asked for it — otherwise the spinner just stops.
        const errorForThisLap = lastAdvice?.error
          && (lastAdvice.lapId == null || lastAdvice.lapId === coachLap?.id);
        return (
        <CoachLogScreen
          coachLog={coachLog} trackName={trackName} sessionLabel={sessionTypeLabel}
          trends={sessionTrends} pace={paceBuckets} coachBucket={coachBucket}
          coachingSet={coachingSet}
          refMismatch={refMismatch} refLabel={profileLabel(refMatch?.ref)}
          lapOptions={sessionLaps} lapId={comparisonLapId} onSelectLap={setComparisonLapId}
          coachLap={coachLap} pinned={coachLapPinned} labelFor={lapSourceLabel}
          lapNotice={coachLapNotice}
          onAskCoach={aiActive && lapEvidence ? askCoachForLap : null} asking={asking}
          llmFocus={forThisLap ? lastAdvice.text : null}
          llmSummary={forThisLap ? lastAdvice.summary : null}
          llmError={errorForThisLap ? lastAdvice.text : null}
          onShowOnLap={coachLap && coachLog?.lapLen > 0 ? (d) => {
            // The analysed lap becomes Analytics' driven lap, and the shared
            // playhead goes to the spot — paused, so it stays there to be read.
            setAnaPlaying(false);
            setComparisonLapId(coachLap.id);
            setPlayhead(d / coachLog.lapLen);
            setTab("compare");
          } : null}
        />
        );
      })()}

      {/* ── LEADERBOARD (published reference laps, by circuit + session) ── */}
      {tab==="board" && (
        <LeaderboardScreen
          laps={storedLaps} driver={activeDriverObj}
          // Demo laps are a replay and can never be published, so the
          // comparability preview must not be based on one either.
          recentLap={coachLap && !isDemoLap(coachLap) ? coachLap : null}
          initialSlug={trackInfo?.slug || null}
          enabled={leaderboardEnabled}
          onUseReference={adoptLeaderboardEntry}
        />
      )}

      {/* ── FORCE FEEDBACK (native FFB engine control) ── */}
      {/* Desktop only — the Rust engine is cfg'd out of the Android build, and
          Shell drops the tab there, so this can never be reached anyway. */}
      {!isAndroid && tab==="ffb" && <FfbScreen ffb={ffb} />}

      </Suspense>
      </ErrorBoundary>
      <LapSaveNotice writes={writes} readError={readError} retryRead={retryRead} exportLap={exportLapSafe}
        rosterError={rosterError || (recoveryFailed && "Profile recovery unavailable. Reopen the app after storage is restored.")} />

      {/* Overlays get a boundary of their own, with no fallback: sharing the
          screens' one would blank the screen behind a modal for the frame its
          chunk takes to arrive, and a modal appearing a frame late is invisible. */}
      <Suspense fallback={null}>
      {leaderboardEnabled && publishPrompt && !pendingPublish && (
        <PublishPrompt
          lap={publishPrompt}
          onPublish={() => { requestPublish(publishPrompt); setPublishPrompt(null); }}
          onDismiss={() => setPublishPrompt(null)}
        />
      )}

      {pendingPublish && (
        <PublishLapModal
          lap={pendingPublish} driver={activeDriverObj}
          busy={publishing} result={publishResult}
          onConfirm={confirmPublish}
          onClose={() => { setPendingPublish(null); setPublishResult(null); }}
        />
      )}

      {/* ── Modals ── */}
      {switchDriverOpen && (
        <SwitchDriverModal
          drivers={drivers} activeDriver={activeDriver} activeLaps={storedLaps} avatars={avatars}
          onPick={setActiveDriver}
          onClose={()=>setSwitchDriverOpen(false)}
          onSignUp={()=>setTab("setup")}
        />
      )}
      {carSetup && <CarSetupModal pb={carSetup} onClose={()=>setCarSetup(null)} />}
      </Suspense>
    </Shell>
  );
}
