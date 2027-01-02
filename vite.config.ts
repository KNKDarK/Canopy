import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// https://vite.dev/config/
export default defineConfig({
  // Separate JS/CSS assets let Tauri enforce script-src 'self' instead of unsafe-inline.
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  // Tauri dev server: fixed port so `tauri dev` (devUrl http://localhost:5173) always finds Vite.
  // `**/.vs/**` is ignored so Windows Visual Studio lock files never crash dev mode.
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ["**/.vs/**"],
    },
  },
  clearScreen: false,
});
