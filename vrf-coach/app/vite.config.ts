import { defineConfig } from "vite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseMapCallouts } from "./src/replay-map";
const manifest = fileURLToPath(
  new URL("./public/generated/riot/manifest.json", import.meta.url),
);
const assets =
  process.env.DC_RIOT_IMAGES !== "0" && existsSync(manifest)
    ? JSON.parse(readFileSync(manifest, "utf8"))
    : { enabled: false, agents: {}, maps: {} };
// Windows packaged shells can expose both logical and resolved cache paths.
const sharedRoot = fileURLToPath(new URL("../", import.meta.url));
// P6-1a: the browser preview's About card shows this version (the desktop App asks Tauri); tests keep them in step.
const version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
export default defineConfig({
  define: {
    __DC_APP_VERSION__: JSON.stringify(version),
    __DC_RIOT_ASSETS__: JSON.stringify(assets),
    __DC_REPLAY_CALLOUTS__: JSON.stringify(
      parseMapCallouts(
        readFileSync(
          new URL("../pipeline/ref/map_minimap.csv", import.meta.url),
          "utf8",
        ),
        readFileSync(
          new URL("../pipeline/ref/map_callouts.csv", import.meta.url),
          "utf8",
        ),
      ),
    ),
  },
  base: "./",
  server: {
    port: 1420,
    strictPort: true,
    fs: { allow: [...new Set([sharedRoot, realpathSync.native(sharedRoot)])] },
  },
  build: { outDir: "dist" },
  clearScreen: false,
});
