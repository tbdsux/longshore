import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vue()],
  // The example servers allow requests from this origin only. To change it, set their WEB_ORIGIN.
  server: { port: 3000, strictPort: true },
});
