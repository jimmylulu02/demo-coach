// Build-time only. Runtime never contacts the asset provider.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const script = fileURLToPath(import.meta.url);
const defaultApp = path.resolve(path.dirname(script), "..");
const defaultHome =
  process.env.VRF_COACH_HOME ||
  (process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA, "vrf-coach")
    : path.join(homedir(), ".vrf-coach"));

const MIRROR_ONLY = "Run the asset fetcher in the external mirrored app workspace (VRF_COACH_HOME/app-workspace/vrf-coach/app)";
function outsideSyncFolder(dir) {
  mkdirSync(dir, { recursive: true });
  const resolved = realpathSync(dir);
  if (/onedrive/i.test(resolved))
    throw Error("Riot assets must stay outside OneDrive");
  // The source copy must never generate assets, even in a checkout outside OneDrive. A checkout has .git at its root
  // (the public repository has no AGENTS.md); run.mjs's mirror in VRF_COACH_HOME has neither.
  if (["AGENTS.md", ".git"].some((f) => existsSync(path.resolve(resolved, "../..", f))))
    throw Error(MIRROR_ONLY);
}
/**
 * P6-1c-fix (Sol 9): decides "in the mirror" positively: the app folder is run.mjs's mirror of this VRF_COACH_HOME,
 * so a source archive without .git or AGENTS.md cannot generate (or delete) assets in its own folder either.
 */
export function inMirror(appDir, home, platform = process.platform) {
  const want = path.join(realpathSync(home), "app-workspace", "vrf-coach", "app");
  const have = realpathSync(appDir);
  return platform === "win32" ? have.toLowerCase() === want.toLowerCase() : have === want;
}

function rows(file) {
  const [header, ...lines] = readFileSync(file, "utf8").trim().split(/\r?\n/);
  const keys = header.split(",");
  return lines.map((line) =>
    Object.fromEntries(line.split(",").map((v, i) => [keys[i], v])),
  );
}

export async function fetchRiotAssets({
  appDir = defaultApp,
  home = defaultHome,
  refDir = path.resolve(appDir, "../pipeline/ref"),
  enabled = process.env.DC_RIOT_IMAGES !== "0",
  offline = false,
  required = false,
  fetcher = fetch,
  warn = console.warn,
} = {}) {
  outsideSyncFolder(appDir);
  outsideSyncFolder(home);
  if (!inMirror(appDir, home)) throw Error(MIRROR_ONLY);
  const output = path.join(appDir, "public/generated/riot");
  const cache = path.join(home, "assets");
  const manifest = { enabled, agents: {}, maps: {} };
  // Remove old staged files, including when switching images off.
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  const missing = [];
  let downloaded = 0,
    cached = 0;
  async function request(url, json = false) {
    if (offline) throw Error("offline (cache only)");
    const res = await fetcher(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw Error(`HTTP ${res.status}`);
    return json
      ? (await res.json()).data
      : Buffer.from(await res.arrayBuffer());
  }
  // Fetch a catalogue only if some corresponding cache entry is missing.
  let agents, maps;
  async function catalog(kind) {
    if (kind === "agents")
      return (agents ??= request(
        "https://valorant-api.com/v1/agents?isPlayableCharacter=true",
        true,
      ));
    return (maps ??= request("https://valorant-api.com/v1/maps", true));
  }
  async function asset(kind, key, filename, resolve) {
    const local = path.join(cache, kind, filename);
    try {
      let valid = false;
      if (existsSync(local)) {
        try {
          const meta = await sharp(local).metadata();
          valid =
            meta.format === "png" &&
            meta.width > 0 &&
            meta.height > 0 &&
            (kind !== "agents" || (meta.width === 64 && meta.height === 64));
        } catch {
          /* A damaged cache entry is downloaded again. */
        }
      }
      if (!valid) {
        const url = resolve(await catalog(kind));
        if (!url)
          throw Error(
            "not present in valorant-api.com catalogue (no substitute used)",
          );
        const parsed = new URL(url);
        if (
          parsed.protocol !== "https:" ||
          parsed.hostname !== "media.valorant-api.com"
        )
          throw Error("unexpected asset URL");
        const data = await request(url);
        const image = sharp(data);
        const png = await (kind === "agents" ? image.resize(64, 64) : image)
          .png()
          .toBuffer();
        mkdirSync(path.dirname(local), { recursive: true });
        const temp = local + ".tmp";
        writeFileSync(temp, png);
        renameSync(temp, local);
        downloaded++;
      } else cached++;
      const destination = path.join(output, kind, filename);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(local, destination);
      manifest[kind][key] = `generated/riot/${kind}/${filename}`;
    } catch (error) {
      missing.push(`${kind}/${key}`);
      warn(`[riot-assets] ${kind}/${key}: ${error.message}`);
    }
  }
  if (enabled) {
    for (const row of rows(path.join(refDir, "agents.csv")))
      await asset(
        "agents",
        row.name_en,
        `${row.agent_id}.png`,
        (data) =>
          data.find((a) => a.uuid.toLowerCase() === row.agent_id.toLowerCase())
            ?.displayIconSmall,
      );
    for (const row of rows(path.join(refDir, "map_minimap.csv")))
      await asset(
        "maps",
        row.map_codename,
        `${row.map_codename}.png`,
        (data) =>
          data.find((m) =>
            m.mapUrl
              ?.split("/")
              .slice(0, -1)
              .some(
                (part) => part.toLowerCase() === row.map_codename.toLowerCase(),
              ),
          )?.displayIcon,
      );
  }
  writeFileSync(
    path.join(output, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  console.log(
    `[riot-assets] ${Object.keys(manifest.agents).length} agents, ${Object.keys(manifest.maps).length} maps; ${downloaded} fetched, ${cached} cached, ${missing.length} missing${enabled ? "" : " (disabled)"}`,
  );
  if (required && missing.length)
    throw Error(`Required Riot assets missing: ${missing.join(", ")}`);
  return { manifest, downloaded, cached, missing };
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  fetchRiotAssets({
    required: process.argv.includes("--require"),
    offline: process.argv.includes("--offline"),
  }).catch((error) => {
    console.error(`[riot-assets] ${error.message}`);
    process.exitCode = 1;
  });
}
