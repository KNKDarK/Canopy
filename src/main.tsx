import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./lib/tauri"; // installs window.canopyHost when running inside the Tauri desktop app (no-op in a browser)
import App from "./App";
import OverlayWindowApp from "./components/OverlayWindowApp";

// ?overlay=1 is loaded by the OS overlay window (Tauri `overlay` window, formerly overlay-host/): bubble only, transparent page.
const overlayWindow = new URLSearchParams(window.location.search).get("overlay") === "1";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {overlayWindow ? <OverlayWindowApp /> : <App />}
  </StrictMode>
);
