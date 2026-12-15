// P5-2 report polish: the recorded copy fixes stay in place (string presence, zh and en).
import { test } from "node:test";
import assert from "node:assert/strict";
import { text } from "../src/i18n";

test("P5-2 A4 (PERF-4 suggestion 4): the unreadable import error names both causes, the replay and the cache write", () => {
  assert.match(text("en", "error.unreadable"), /replay cannot be read, or the cache could not be written/);
  assert.match(text("zh-CN", "error.unreadable"), /回放读不了，或者缓存写不进去/);
});

test("P5-2 read-through: zh weak-item titles read naturally; settings labels match their controls", () => {
  assert.equal(text("zh-CN", "problems:weak.gunfight.title"), "对枪比同场略吃亏");
  assert.equal(text("zh-CN", "problems:weak.economy.title"), "和队伍起枪不同步的回合略多于同场");
  // the cache row is not a second "缓存" under the "缓存" heading
  assert.notEqual(text("zh-CN", "settings.cache_location"), text("zh-CN", "settings.cache"));
  assert.notEqual(text("en", "settings.cache_location"), text("en", "settings.cache"));
  // the map style help names the same "outline" as its button
  assert.doesNotMatch(text("en", "replay.map_style_help"), /footprint/);
});
