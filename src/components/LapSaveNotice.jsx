import React from "react";
import { formatLapTime } from "../lib/format.js";

export default function LapSaveNotice({ writes, readError, retryRead, exportLap, rosterError }) {
  const entries = writes.entries();
  if (!entries.length && !readError && !rosterError) return null;
  const button = { color: "inherit", background: "#ffffff14", border: "1px solid #ffffff50",
    padding: "6px 10px", borderRadius: 6, cursor: "pointer", marginLeft: 8 };
  return <aside role="status" style={{ position: "fixed", bottom: "max(12px, env(safe-area-inset-bottom))",
    left: "50%", transform: "translateX(-50%)", zIndex: 160, background: "#191d25", color: "#ffd386",
    padding: "10px 16px", borderRadius: 10, boxShadow: "0 4px 20px #0008", fontSize: 13,
    width: "max-content", maxWidth: "92vw", maxHeight: "28vh", overflow: "auto", boxSizing: "border-box" }}>
    {rosterError && <div>{rosterError}</div>}
    {readError && <div>{readError}<button style={button} onClick={retryRead}>Retry load</button></div>}
    {entries.map(({lap, pending}) => <div key={lap.id}>
      {lap.meta.driver} · Lap {lap.lapNumber} · {formatLapTime(lap.lapTime, 3)}
      {pending ? " · Saving…" : <>
        {" · Unsaved. Retry or export before closing."}
        <button style={button} onClick={() => writes.save(lap)}>Retry save</button>
      </>}
      <button style={button} onClick={() => exportLap(lap)}>Export lap</button>
    </div>)}
  </aside>;
}
