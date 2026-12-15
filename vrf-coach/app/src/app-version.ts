// P6-1a: the version the About card shows. The desktop App asks Tauri (`getVersion()`, i.e. tauri.conf.json); the
// browser preview uses this build-time constant, which vite.config.ts takes from package.json. tests/release.test.ts
// keeps every version file in step, so both say the same.
import { getVersion } from "@tauri-apps/api/app";

declare const __DC_APP_VERSION__: string;
export const buildVersion: string =
  typeof __DC_APP_VERSION__ === "undefined" ? "" : __DC_APP_VERSION__;

export async function appVersion(native: boolean): Promise<string> {
  return native ? getVersion() : buildVersion;
}
