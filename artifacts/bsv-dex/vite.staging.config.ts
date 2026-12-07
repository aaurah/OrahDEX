import { defineConfig, mergeConfig } from "vite";
import appConfig from "./vite.config";

/** Kept for existing manual preview builds; now compiles the full application. */
export default mergeConfig(appConfig, defineConfig({
  base: process.env.BASE_PATH ?? "/",
  build: {
    emptyOutDir: true,
    rollupOptions: {
      input: new URL("./index.html", import.meta.url).pathname,
    },
  },
}));
