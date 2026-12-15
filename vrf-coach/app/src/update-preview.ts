// Browser-only development preview of Settings → About → "Check for updates" (`?updatePreview=<state>`), for
// screenshots and tests/update-check.test.ts. Absent from production builds (backend.ts loads it through `preview`).
// It never touches the network.
import { buildVersion } from "./app-version";
import type { UpdateOutcome } from "./backend";

export const mode = () => new URLSearchParams(location.search).get("updatePreview");
/** How often the preview was asked to check / install (tests read these). */
export const calls = { check: 0, install: 0 };
const NOTES =
  "Reads replays from the newest game patch.\nFixes the round review on Abyss.\n\n读取最新游戏版本的回放。\n修复深海要塞的回合复盘。";

export async function check(): Promise<UpdateOutcome> {
  calls.check += 1;
  await new Promise((done) => setTimeout(done, 50));
  const state = mode();
  if (state === "current") return { status: "current", version: buildVersion };
  if (state === "available" || state === "busy" || state === "signature" || state === "timeout")
    return { status: "available", version: "1.0.1", current: buildVersion, notes: NOTES };
  throw Error(`update.error.${state || "failed"}`);
}

export async function install(version: string): Promise<void> {
  calls.install += 1;
  const state = mode();
  if (state === "busy" || state === "signature" || state === "timeout") throw Error(`update.error.${state}`);
  if (version !== "1.0.1") throw Error("update.error.stale");
  // The real App closes here and the installer takes over: the preview just stays "installing".
  await new Promise(() => {});
}
