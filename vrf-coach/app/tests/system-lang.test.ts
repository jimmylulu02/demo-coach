// P6-1d (user decision 2026-12-14): the first run starts in the system language; a saved choice always wins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startLang, systemLang, webviewLanguages } from "../src/system-lang";

test("Chinese systems start in Chinese, every other system in English", () => {
  for (const zh of [["zh-CN"], ["zh-TW"], ["zh-Hans-CN"], ["zh-Hant-HK", "en-US"], ["zh"], ["ZH-cn"], ["zh_CN"], [" zh-CN "]])
    assert.equal(systemLang(zh), "zh-CN", JSON.stringify(zh));
  for (const en of [["en-US"], ["de-DE"], ["en-US", "zh-CN"], ["ja-JP"], ["zha"], ["x-zh"], [], undefined, [""], [undefined], [null, 3]])
    assert.equal(systemLang(en as unknown[] | undefined), "en", JSON.stringify(en));
  // an empty first entry is skipped: the next preference decides
  assert.equal(systemLang(["", "zh-CN"]), "zh-CN");
});

test("a saved language wins over the system; a missing or unknown one falls back to the system", () => {
  assert.equal(startLang("en", ["zh-CN"]), "en", "saved en on a Chinese system stays en");
  assert.equal(startLang("zh-CN", ["en-US"]), "zh-CN");
  for (const saved of [undefined, null, "", "fr", "zh", 1])
    assert.equal(startLang(saved, ["zh-Hans-CN"]), "zh-CN", JSON.stringify(saved));
  assert.equal(startLang(undefined, ["de-DE"]), "en");
  assert.equal(startLang(undefined, undefined), "en");
});

test("the webview's languages: navigator.languages first, then navigator.language", () => {
  assert.deepEqual(webviewLanguages({ languages: ["zh-CN", "en"], language: "zh-CN" }), ["zh-CN", "en", "zh-CN"]);
  assert.deepEqual(webviewLanguages({ language: "en-US" }), ["en-US"]);
  assert.deepEqual(webviewLanguages({ languages: [], language: "zh-TW" }), ["zh-TW"]);
  assert.deepEqual(webviewLanguages({}), [""]);
  assert.equal(systemLang(webviewLanguages({ languages: [], language: "zh-TW" })), "zh-CN");
});
