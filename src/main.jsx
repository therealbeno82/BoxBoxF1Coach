import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import ErrorBoundary, { CrashPanel } from "./components/ErrorBoundary.jsx";

// The LAST-RESORT boundary. If the throw came from the shell itself there is no
// working part of the UI left to return to, so the only honest offer is a
// reload. The one thing worth saying plainly is that the laps are fine: a blank
// app looks exactly like having lost them, and nothing in IndexedDB is touched
// by a render error.
createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ErrorBoundary
      fallback={(error) => (
        <CrashPanel
          fullScreen
          title="F1 Coach hit an unexpected error"
          detail={(
            <>
              The app stopped drawing and can't carry on. Reloading starts it
              again from scratch.
              <br /><br />
              <strong>Your laps are safe</strong> — everything recorded is kept in
              the app's own database, which a display error can't reach.
            </>
          )}
          error={error}
          actions={[{ label: "Reload", primary: true, onClick: () => window.location.reload() }]}
        />
      )}
    >
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
