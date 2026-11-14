import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Planner } from "./planner";
import { Studio } from "./studio";
import {
  inspectLegacyQueue,
  exportLegacyQueue,
  type LegacyQueue,
} from "./legacyRecovery";
import "./style.css";
function App() {
  const [tab, setTab] = useState("planner"),
    [queue, setQueue] = useState<LegacyQueue | null>(null),
    [recoveryError, setRecoveryError] = useState("");
  useEffect(() => {
    inspectLegacyQueue()
      .then(setQueue)
      .catch(() =>
        setRecoveryError(
          "Legacy offline queue could not be inspected. Reload to try again.",
        ),
      );
    // Update any old registration; registering the retirement worker also covers older script URLs.
    if ("serviceWorker" in navigator)
      navigator.serviceWorker
        .getRegistrations()
        .then(async (registrations) => {
          if (registrations.length)
            await navigator.serviceWorker.register("/sw.js", {
              scope: "/",
              updateViaCache: "none",
            });
        })
        .catch(() => {});
  }, []);
  return (
    <>
      <header className="app-header">
        <a
          className="brand"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            setTab("planner");
          }}
        >
          Cadence<span>Make room for practice.</span>
        </a>
        <nav aria-label="Workspace">
          <button
            aria-current={tab === "planner" ? "page" : undefined}
            onClick={() => setTab("planner")}
          >
            Planner
          </button>
          <button
            aria-current={tab === "studio" ? "page" : undefined}
            onClick={() => setTab("studio")}
          >
            Piano Studio
          </button>
        </nav>
        <span className="timezone">Asia/Amman</span>
      </header>
      {queue && (
        <aside className="recovery">
          <div>
            <strong>Your legacy offline queue is still here.</strong>
            <p>
              Export a copy before reviewing these unsent changes. Dismissing
              leaves the original queue intact.
            </p>
          </div>
          <button
            onClick={() =>
              exportLegacyQueue(queue).catch((e) => setRecoveryError(String(e)))
            }
          >
            Export Legacy Offline Queue
          </button>
          <button onClick={() => setQueue(null)}>Dismiss</button>
        </aside>
      )}
      {recoveryError && <p role="alert">{recoveryError}</p>}
      <main>{tab === "planner" ? <Planner /> : <Studio />}</main>
      <footer>Cadence · A place for the work, and the music.</footer>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
