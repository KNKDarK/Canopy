import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import OverlayWindowApp from "./components/OverlayWindowApp";

// ?overlay=1 is loaded by the optional OS overlay host (overlay-host/): bubble only, transparent page.
const overlayWindow = new URLSearchParams(window.location.search).get("overlay") === "1";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {overlayWindow ? <OverlayWindowApp /> : <App />}
  </StrictMode>
);
