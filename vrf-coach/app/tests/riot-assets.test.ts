import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
const { fetchRiotAssets } = await import(
  String(new URL("../scripts/fetch-riot-assets.mjs", import.meta.url))
);

test("asset fetching resizes agents, preserves maps, reuses offline cache, enforces require and disables cleanly", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "dc-riot-test-"));
  // run.mjs's layout: the mirror of the app inside VRF_COACH_HOME
  const home = path.join(temp, "cache"),
    appDir = path.join(home, "app-workspace/vrf-coach/app"),
    refDir = path.join(temp, "ref");
  mkdirSync(refDir, { recursive: true });
  writeFileSync(
    path.join(refDir, "agents.csv"),
    "agent_id,name_en\nagent-one,Phoenix\nagent-two,KAY/O\n",
  );
  writeFileSync(path.join(refDir, "map_minimap.csv"), "map_codename\nAscent\n");
  const png = await sharp({
    create: { width: 100, height: 80, channels: 4, background: "white" },
  })
    .png()
    .toBuffer();
  let calls = 0;
  const fetcher = async (url: string) => {
    calls++;
    return {
      ok: true,
      json: async () => ({
        data: url.includes("/agents")
          ? ["agent-one", "agent-two"].map((uuid) => ({
              uuid,
              displayIconSmall: `https://media.valorant-api.com/${uuid}.png`,
            }))
          : [
              {
                mapUrl: "/Game/Maps/Ascent/Ascent",
                displayIcon: "https://media.valorant-api.com/map.png",
              },
            ],
      }),
      arrayBuffer: async () => png,
    };
  };
  const options = {
    appDir,
    home,
    refDir,
    fetcher,
    required: true,
    enabled: true,
    warn: () => {},
  };
  try {
    const first = await fetchRiotAssets(options);
    assert.equal(first.downloaded, 3);
    assert.equal(calls, 5);
    assert.equal(
      (await sharp(path.join(home, "assets/agents/agent-one.png")).metadata())
        .width,
      64,
    );
    const map = await sharp(
      path.join(home, "assets/maps/Ascent.png"),
    ).metadata();
    assert.deepEqual([map.width, map.height], [100, 80]);
    const second = await fetchRiotAssets({ ...options, offline: true });
    assert.equal(second.cached, 3);
    assert.equal(
      calls,
      5,
      "a warm build must not make even a catalogue request",
    );
    rmSync(path.join(home, "assets/agents/agent-two.png"));
    await assert.rejects(
      fetchRiotAssets({ ...options, offline: true }),
      /Required Riot assets missing: agents\/KAY\/O/,
    );
    const failed = await fetchRiotAssets({
      ...options,
      offline: true,
      required: false,
    });
    assert.equal(failed.manifest.agents["KAY/O"], undefined);
    assert.equal(
      existsSync(
        path.join(appDir, "public/generated/riot/agents/agent-two.png"),
      ),
      false,
    );
    const disabled = await fetchRiotAssets({ ...options, enabled: false });
    assert.deepEqual(disabled.manifest, {
      enabled: false,
      agents: {},
      maps: {},
    });
    assert.equal(calls, 5);
    assert.deepEqual(
      JSON.parse(
        readFileSync(
          path.join(appDir, "public/generated/riot/manifest.json"),
          "utf8",
        ),
      ),
      disabled.manifest,
    );
    assert.equal(
      existsSync(path.join(appDir, "public/generated/riot/agents")),
      false,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("P6-1c: the fetcher refuses a checkout (private or public repository, or a source archive), never deleting its generated folder", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "dc-riot-guard-"));
  try {
    // P6-1c-fix (Sol 9): a source archive has neither .git nor AGENTS.md; only the mirror in VRF_COACH_HOME may run it
    for (const marker of ["AGENTS.md", ".git", "source archive", "another workspace"]) {
      const repo = path.join(temp, marker.replace(/[. ]/g, "-"));
      const appDir = marker === "another workspace" ? path.join(temp, "cache/app-workspace/other/app") : path.join(repo, "vrf-coach/app");
      const kept = path.join(appDir, "public/generated/riot/keep.txt");
      mkdirSync(path.dirname(kept), { recursive: true });
      writeFileSync(kept, "x");
      if (marker === ".git") mkdirSync(path.join(repo, ".git"));
      else if (marker === "AGENTS.md") writeFileSync(path.join(repo, marker), "x");
      await assert.rejects(
        fetchRiotAssets({ appDir, home: path.join(temp, "cache"), enabled: false }),
        /external mirrored app workspace/,
      );
      assert.ok(existsSync(kept), `${marker}: nothing deleted`);
    }
    // the mirror itself runs
    const mirror = path.join(temp, "cache/app-workspace/vrf-coach/app");
    mkdirSync(mirror, { recursive: true });
    const done = await fetchRiotAssets({ appDir: mirror, home: path.join(temp, "cache"), enabled: false, refDir: temp });
    assert.equal(done.manifest.enabled, false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
