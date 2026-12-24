import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `bun run dev` prints the server's address. Pass it as LINES_DEV_API to work on the page with live reload.
const api = process.env.LINES_DEV_API;
export default defineConfig({
  root: "src/web",
  plugins: [react()],
  build: { outDir: "../../dist", emptyOutDir: true, target: "es2023" },
  server: api ? { proxy: { "/api": api } } : undefined,
});
