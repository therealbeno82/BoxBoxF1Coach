import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import ErrorBoundary, { CrashPanel } from "./components/ErrorBoundary.jsx";

// The LAST-RESORT boundary. If the throw came from the shell itself there is no
// working part of the UI left to return to, so the only honest offer is a
// reload. An in-memory lap may still be waiting for a successful write.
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
              Saved laps stay in the app's database. Reloading can lose laps
              that had not finished saving.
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
