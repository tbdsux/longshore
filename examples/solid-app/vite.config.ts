import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [solid()],
  // The example servers allow requests from this origin only. To change it, set their WEB_ORIGIN.
  server: { port: 3000, strictPort: true },
});
