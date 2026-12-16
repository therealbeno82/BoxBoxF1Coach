// Drives the native FFB engine from React.
// ─────────────────────────────────────────────────────────────────────────────
// • Subscribes to the engine's "ffb_status" (device/connection) Tauri event.
//   The high-rate "ffb_gauges" stream lives in the separate useFfbGauges hook
//   below — mount that only where the gauges are actually rendered (FfbScreen),
//   so its ~30 Hz updates never re-render the rest of the app.
// • Invokes the engine's commands (device enumerate/open/close, push settings,
//   master enable, reset peak-force).
// • Owns persistence: settings + named profiles live in localStorage and are
//   pushed to the stateless-ish Rust engine.
//
// Diagnostic test-force / test-rumble values are live but never persisted, so the
// wheel can't spin unexpectedly on the next launch.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri, isAndroid } from "../lib/env.js";
import { save } from "@tauri-apps/plugin-dialog";
import { useTauriEvents } from "./useTauriEvents.js";

// Is there a native FFB engine on the other end of the IPC at all? `inTauri`
// alone is no longer the right test: Android IS Tauri, but its Rust side is
// built with `mod ffb` cfg'd out (SDL2 can't cross-compile and a phone has no
// wheel), so the seven FFB commands simply aren't registered there. Invoking
// them would reject on every call. The hook stays mounted either way — React's
// rules of hooks mean the caller can't conditionally skip it — it just goes
// quiet, and BoxBoxApp never renders the screen that would use it.
const ffbAvailable = inTauri && !isAndroid;

// Browser-dev fallback only. Inside Tauri the engine's own defaults are fetched
// via `get_ffb_defaults` on mount (single source of truth: ffb/settings.rs).
export const DEFAULT_FFB_SETTINGS = {
  overallStrength: 0.85,
  gripLossStrength: 0.70,
  understeerStrength: 0.80,
  oversteerStrength: 0.90,
  peakEmphasis: 0.0,
  smoothing: 0.15,
  smootherShape: "twoPole",
  minSpeedKmh: 10,
  ffbUpdateHz: 200,
  maxForceN: 12000,
  invertForce: false,
  lockupStrength: 0.60,
  lockupHz: 28,
  wheelspinStrength: 0.40,
  wheelspinHz: 10,
  scrubStrength: 0.50,
  scrubHz: 45,
  brakingStrength: 0.50,
  brakingInvert: false,
  maxOutput: 1.0,
  softStartSec: 0.50,
  ttStartHoldSec: 6.0,
  runUpReleaseM: 500,
  minForce: 0.0,
  rearLockupStrength: 0.40,
  rearLockupHz: 22.4,
  tyreModel: "classic",
  trailCollapseDeg: 10,
  trailCollapseMode: "fixed",
  fullSlideWeight: 0.50,
  slideKick: 0.0,
  rumbleRenderer: "device",
  softClip: 0.0,
  gripCompensation: 0.0,
  limitCueOn: false,
  limitCueDepth: 0.25,
  limitCueOnset: 0.90,
  scrubTrigger: "fixed",
  // Effect toggles: the tyre-rumble cues were always on; everything added with
  // the toggles starts off, so a saved profile feels the same until changed.
  lockupOn: true,
  rearLockupOn: true,
  wheelspinOn: true,
  scrubOn: true,
  kerbOn: false,
  kerbStrength: 0.50,
  surfaceOn: false,
  surfaceStrength: 0.50,
  shiftOn: false,
  shiftStrength: 0.40,
  absOn: false,
  absStrength: 0.50,
  tyreDamageOn: false,
  tyreDamageStrength: 0.50,
  brakeTickOn: false,
  brakeTickStrength: 0.50,
  lowSpeedOn: false,
  lowSpeedStrength: 0.40,
  speedDampingOn: false,
  speedDampingStrength: 0.50,
  brakeDamperOn: false,
};

const SETTINGS_KEY = "f1coach.ffbSettings";
const PROFILES_KEY = "f1coach.ffbProfiles";
const ACTIVE_KEY = "f1coach.ffbActiveProfile";
const ENABLED_KEY = "f1coach.ffbEnabled";
const RATE_MIGRATED_KEY = "f1coach.ffbRateMigrated";

// Settings the engine no longer has. Saved settings and profiles from before
// still carry them; dropping them here stops them lingering in storage and keeps
// such a profile from reading as MODIFIED the moment it loads. (The engine
// ignores unknown keys, so leaving them would be harmless, just untidy.)
const REMOVED_KEYS = [
  "loadSensitivity", "loadRefN",
  "bumpsOn", "bumpsStrength", "engineOn", "engineStrength", "bottomingOn", "bottomingStrength",
  "slewLimit",
  "impactOn", "impactStrength", "crashProtectOn", "crashProtectFloor", "crashProtectSec",
  "tugOn", "tugStrength",
  "interpolation", "interpDelayFrac",
  "damping",
];

const clean = (s) => {
  const out = { ...s };
  delete out.testForce;
  delete out.testRumble;
  for (const k of REMOVED_KEYS) delete out[k];
  return out;
};

// Rear Lockup Pitch used to be fixed at 0.8× the (front) Lockup Pitch. A saved
// setting or profile from before it existed is given exactly that, so nobody's
// rear judder moves until they move it — the default (22.4) is that of the
// default front pitch, which would be wrong for anyone who had tuned the front.
const upgrade = (s) => (s && s.rearLockupHz == null && Number.isFinite(s.lockupHz)
  ? { ...s, rearLockupHz: Math.round(s.lockupHz * 0.8 * 10) / 10 }
  : s);

const hasSavedSettings = () => !!localStorage.getItem(SETTINGS_KEY);

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
    // One-time: 90 Hz used to be an unreachable "ceiling" — the loop was pinned
    // to the game's 60 Hz packets. Now that it free-runs, lift a legacy saved
    // value to the direct-drive default once, without blocking a later choice.
    if (!localStorage.getItem(RATE_MIGRATED_KEY)) {
      localStorage.setItem(RATE_MIGRATED_KEY, "1");
      if (saved.ffbUpdateHz != null && saved.ffbUpdateHz < DEFAULT_FFB_SETTINGS.ffbUpdateHz) {
        saved.ffbUpdateHz = DEFAULT_FFB_SETTINGS.ffbUpdateHz;
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(clean(saved)));
      }
    }
    return clean({ ...DEFAULT_FFB_SETTINGS, ...upgrade(saved) });
  } catch {
    return { ...DEFAULT_FFB_SETTINGS };
  }
}
function loadProfiles() {
  try {
    return JSON.parse(localStorage.getItem(PROFILES_KEY)) || {};
  } catch {
    return {};
  }
}


// The coach's brake points (lap fractions) for the Brake Marker effect. Sent
// whether or not the effect is on — the engine only reads them while it is —
// and an empty list whenever the spoken calls are muted, so the wheel never
// ticks off a reference the coach itself won't use.
export const pushBrakeMarks = (fracs) => {
  // Finite numbers only: JSON turns NaN into null (the engine drops those too).
  if (ffbAvailable) invoke("set_ffb_marks", { fracs: fracs.filter(Number.isFinite) }).catch(() => {});
};

export function useFfbEngine() {
  const [commandError, setCommandError] = useState("");
  const reportError = useCallback((e) => setCommandError(String(e?.message || e)), []);
  const pushSettings = useCallback((settings) => {
    if (ffbAvailable) invoke("set_ffb_settings", { settings }).catch(reportError);
  }, [reportError]);
  const remember = useCallback((key, value) => {
    try { localStorage.setItem(key, value); }
    catch { setCommandError("Wheel settings could not be saved on this device."); }
  }, []);
  const [settings, setSettingsState] = useState(loadSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // The engine's authoritative default tuning — fetched from Rust on mount so
  // "Reset all" / fresh installs can never drift from ffb/settings.rs.
  const defaultsRef = useRef(DEFAULT_FFB_SETTINGS);
  const [status, setStatus] = useState({ deviceOpen: false, healthy: false, damper: false, friction: false, sine: false, deviceName: null, activeIndex: -1, enabled: true, error: "" });
  const [devices, setDevices] = useState([]);
  const [enabled, setEnabledState] = useState(() => localStorage.getItem(ENABLED_KEY) !== "0");
  const [profiles, setProfiles] = useState(loadProfiles);
  // Latest profiles for the profile actions below, so their localStorage writes
  // can stay OUTSIDE the state updater (the same rule setSetting follows).
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const [activeProfile, setActiveProfile] = useState(() => localStorage.getItem(ACTIVE_KEY) || "");

  // ffb_status is emitted on CHANGE only, and the engine starts before this page
  // listens — an "SDL init failed" raised at startup went out to nobody. Ask for
  // the current value on mount too; an event that has already arrived wins.
  const sawStatusRef = useRef(false);
  useTauriEvents({
    ffb_status: (e) => { sawStatusRef.current = true; setStatus(e.payload); },
  });
  useEffect(() => {
    if (!ffbAvailable) return;
    let cancelled = false;
    invoke("get_ffb_status")
      .then((st) => { if (!cancelled && st && !sawStatusRef.current) setStatus(st); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const refreshDevices = useCallback(async () => {
    if (!ffbAvailable) { setDevices([]); return; }
    try { setDevices(await invoke("get_ffb_devices")); } catch { setDevices([]); }
  }, []);

  // On mount: hand the engine our persisted settings + enabled state, list wheels,
  // and pull its default tuning (a fresh install adopts it as the live settings).
  useEffect(() => {
    let cancelled = false;
    pushSettings(settingsRef.current);
    if (ffbAvailable) {
      invoke("set_ffb_enabled", { enabled }).catch(reportError);
      invoke("get_ffb_defaults").then((d) => {
        if (cancelled) return;
        const merged = clean({ ...DEFAULT_FFB_SETTINGS, ...d });
        defaultsRef.current = merged;
        if (!hasSavedSettings()) {
          setSettingsState(merged);
          pushSettings(merged);
        }
      }).catch(() => {});
    }
    refreshDevices();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A self-repair in the engine can re-enumerate behind this list's back (it
  // reopens a lost wheel by NAME, since the haptic index moves when the device
  // list changes), leaving the rows here pointing at the old indices. Rust only
  // ever reports a name and an index that agree, so the two disagreeing here
  // means exactly one thing: our copy is stale. Re-pull it — once per mismatch,
  // so a name the engine reports and enumeration doesn't can't spin.
  const chasedRef = useRef(null);
  useEffect(() => {
    const { deviceName, activeIndex } = status;
    const row = devices.find((d) => d.index === activeIndex);
    if (!deviceName || (row && row.name === deviceName)) { chasedRef.current = null; return; }
    const key = `${deviceName}@${activeIndex}`;
    if (chasedRef.current === key) return;
    chasedRef.current = key;
    refreshDevices();
  }, [status, devices, refreshDevices]);


  // Side effects stay OUTSIDE the state updater (updaters must stay pure —
  // StrictMode double-invokes them); settingsRef always holds the latest value.
  const setSetting = useCallback((key, value) => {
    const next = { ...settingsRef.current, [key]: value };
    // Now, not at the next render: two calls before React re-renders (one
    // handler setting two keys) would otherwise each start from the same old
    // settings, and the first would be lost.
    settingsRef.current = next;
    setCommandError("");
    pushSettings(next);
    remember(SETTINGS_KEY, JSON.stringify(clean(next)));
    setSettingsState(next);
  }, [pushSettings, remember]);

  const applySettings = useCallback((s) => {
    const next = clean({ ...defaultsRef.current, ...upgrade(s) });
    settingsRef.current = next;
    setSettingsState(next);
    setCommandError("");
    pushSettings(next);
    remember(SETTINGS_KEY, JSON.stringify(next));
  }, [pushSettings, remember]);

  const resetSettings = useCallback(() => applySettings(defaultsRef.current), [applySettings]);

  const openDevice = useCallback(async (index) => {
    if (!ffbAvailable) return;
    try { await invoke("open_ffb_device", { index }); }
    catch { /* the error surfaces via ffb_status */ }
  }, []);

  const closeDevice = useCallback(() => {
    if (ffbAvailable) invoke("close_ffb_device").catch(reportError);
  }, [reportError]);

  const setEnabled = useCallback((v) => {
    setEnabledState(v);
    setCommandError("");
    if (ffbAvailable) invoke("set_ffb_enabled", { enabled: v }).catch((error) => {
      setEnabledState(!v);
      reportError(error);
    });
    remember(ENABLED_KEY, v ? "1" : "0");
  }, [remember, reportError]);

  const resetPeak = useCallback(() => { if (ffbAvailable) invoke("reset_ffb_peak").catch(() => {}); }, []);
  // Forget the Auto collapse angle's learned tyre curve (a new car or circuit).
  const relearnSlideAngle = useCallback(() => { if (ffbAvailable) invoke("relearn_ffb_slide_angle").catch(() => {}); }, []);

  // Save the engine's bounded history — the output the wheel received plus the
  // tyre log — for offline analysis with scripts/analyze-ffb-trace.mjs.
  //
  // The Rust side writes the file itself (`save_ffb_trace`): a full trace is
  // ~5 MB, and fetching it into the page only to send it back to be written
  // was a round trip that could fail with nothing on screen to say so. Every
  // outcome is therefore RETURNED, never swallowed, so the button can report it:
  // { ok: true, path, samples, tyre, bytes } or { ok: false, reason, error }.
  const exportTrace = useCallback(async () => {
    if (!ffbAvailable) return { ok: false, reason: "unavailable" };
    try {
      // The tyre log records with or without a wheel open, so a trace with no
      // output samples can still be worth saving: it is the tyre curve.
      const [samples, tyre] = await invoke("ffb_trace_counts");
      if (!samples && !tyre) return { ok: false, reason: "empty" };
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const path = await save({
        defaultPath: `ffb-trace-${stamp}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return { ok: false, reason: "cancelled" };
      const saved = await invoke("save_ffb_trace", { path });
      return { ok: true, path, ...saved };
    } catch (e) {
      return { ok: false, reason: "error", error: String(e?.message || e) };
    }
  }, []);

  // Profiles (localStorage map name → settings).
  const saveProfileAs = useCallback((name) => {
    const nm = (name || "").trim();
    if (!nm) return;
    const next = { ...profilesRef.current, [nm]: clean(settingsRef.current) };
    localStorage.setItem(PROFILES_KEY, JSON.stringify(next));
    setProfiles(next);
    setActiveProfile(nm);
    localStorage.setItem(ACTIVE_KEY, nm);
  }, []);

  const saveActive = useCallback(() => {
    if (activeProfile) saveProfileAs(activeProfile);
  }, [activeProfile, saveProfileAs]);

  const loadProfile = useCallback((name) => {
    const p = profiles[name];
    if (!p) return;
    applySettings(p);
    setActiveProfile(name);
    localStorage.setItem(ACTIVE_KEY, name);
  }, [profiles, applySettings]);

  const deleteProfile = useCallback((name) => {
    const next = { ...profilesRef.current };
    delete next[name];
    localStorage.setItem(PROFILES_KEY, JSON.stringify(next));
    setProfiles(next);
    if (activeProfile === name) {
      localStorage.removeItem(ACTIVE_KEY);
      setActiveProfile("");
    }
  }, [activeProfile]);

  // "MODIFIED": current sliders differ from the active profile's saved values.
  // The profile is filled in from the defaults exactly as loadProfile fills it,
  // so one saved before a setting existed doesn't read as modified just for
  // lacking that key.
  const dirty = useMemo(() => {
    if (!activeProfile || !profiles[activeProfile]) return false;
    const asLoaded = clean({ ...defaultsRef.current, ...upgrade(profiles[activeProfile]) });
    return JSON.stringify(clean(settings)) !== JSON.stringify(asLoaded);
  }, [settings, profiles, activeProfile]);

  return {
    settings, setSetting, applySettings, resetSettings,
    status, devices, refreshDevices,
    openDevice, closeDevice, resetPeak, relearnSlideAngle, exportTrace,
    enabled, setEnabled, commandError,
    profiles, activeProfile, dirty, saveProfileAs, saveActive, loadProfile, deleteProfile,
    // "Open" is not the same as "producing force" — another app acquiring the
    // wheel stops our effects behind a handle that stays valid. The engine's
    // `healthy` flag is the one that means the wheel actually responds, so it,
    // not `deviceOpen`, is what the FFB pill reports.
    connected: !!status.deviceOpen && status.healthy !== false,
  };
}

// Live monitor data ("ffb_gauges", ~30 Hz while anything changes). A separate
// hook so only the component that renders the gauges (FfbScreen) pays for the
// re-renders — mounting it at the app root would re-render the whole tree.
export function useFfbGauges() {
  const [gauges, setGauges] = useState(null);
  useTauriEvents({
    ffb_gauges: (e) => setGauges(e.payload),
  });
  return gauges;
}
