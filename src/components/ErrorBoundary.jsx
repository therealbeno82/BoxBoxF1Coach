// ─── ERROR BOUNDARY ──────────────────────────────────────────────────────────
// The app had none, so any throw during render unmounted the whole tree to a
// blank page — mid-session, with no way back but killing the window. That is the
// wrong failure for software someone is reading while driving, and it reads as
// lost data even though nothing in IndexedDB is touched by a render error.
//
// A boundary has to be a class: there is no hook form of
// getDerivedStateFromError, and React has said there won't be one.
//
// WHAT THIS CATCHES, and what it deliberately cannot. Boundaries see throws from
// render, from the lifecycle, and rejections surfaced through Suspense — which
// now includes a lazy screen chunk that fails to load (see `splitOut` in
// BoxBoxApp). They do NOT see event handlers, async work, or the telemetry
// fan-out, because none of those run inside React's render. The per-listener
// try/catch in lib/telemetryStore.js is the other half of this, and neither half
// covers the other's path.
//
// `resetKey` is how a boundary stops being permanently broken: a screen that
// throws should not still be throwing after the driver navigates away and back,
// so the screen-level boundary passes the active tab and clears itself when it
// changes. The root boundary passes nothing — if the shell itself failed, the
// only honest offer is a reload.

import { Component } from "react";
import { C, FONT } from "../lib/ui/tokens.js";

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
    this.reset = () => this.setState({ error: null });
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // The component stack is the useful half — it names the screen that threw,
    // which the message alone usually doesn't.
    console.error("render failed:", error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) this.reset();
  }

  render() {
    if (!this.state.error) return this.props.children;
    return this.props.fallback(this.state.error, this.reset);
  }
}

// The shared crash panel, so the two placements can't drift apart visually.
// `actions` is whatever the site can honestly offer: a reload at the root, a
// retry on a screen whose boundary can clear itself.
export function CrashPanel({ title, detail, error, actions, fullScreen }) {
  return (
    <div style={{
      display: "flex", alignItems: "center", justifyContent: "center",
      ...(fullScreen
        ? { position: "fixed", inset: 0, background: C.bg, zIndex: 9999 }
        : { minHeight: 320, padding: 24 }),
      fontFamily: FONT.ui,
    }}>
      <div style={{
        maxWidth: 560, width: "100%", background: C.surface,
        border: `1px solid ${C.line}`, borderRadius: 12, padding: "22px 24px",
      }}>
        <div style={{
          fontFamily: FONT.cond, fontSize: 22, fontWeight: 700,
          letterSpacing: .5, color: C.text, marginBottom: 8,
        }}>{title}</div>

        <div style={{ fontSize: 13, lineHeight: 1.6, color: C.textBody }}>{detail}</div>

        <div style={{
          marginTop: 14, padding: "10px 12px", background: C.inset,
          border: `1px solid ${C.line}`, borderRadius: 8,
          fontFamily: FONT.mono, fontSize: 11, lineHeight: 1.5,
          color: C.textMuted, wordBreak: "break-word",
        }}>
          {String(error?.message || error) || "Unknown error"}
          {error?.stack && (
            <details style={{ marginTop: 8 }}>
              <summary style={{ cursor: "pointer", color: C.textDim }}>Stack</summary>
              <pre style={{
                margin: "6px 0 0", whiteSpace: "pre-wrap",
                fontSize: 10, color: C.textFaint,
              }}>{error.stack}</pre>
            </details>
          )}
        </div>

        {actions?.length > 0 && (
          <div style={{ display: "flex", gap: 10, marginTop: 16, flexWrap: "wrap" }}>
            {actions.map((a) => (
              <button key={a.label} onClick={a.onClick} style={{
                background: a.primary ? C.accent : "transparent",
                color: a.primary ? C.onAccent : C.textBody,
                border: `1px solid ${a.primary ? C.accent : C.borderStrong}`,
                borderRadius: 8, padding: "9px 16px", cursor: "pointer",
                fontFamily: FONT.ui, fontSize: 13, fontWeight: 600,
              }}>{a.label}</button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
