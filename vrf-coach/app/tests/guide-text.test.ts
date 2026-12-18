// POL-1b fix 1 (Neon N1): Settings' line about the guide page must not promise a picture for every step while some
// steps have none ("准备回放" is in the game, "都在这台电脑上" has nothing to click). Read from guide.tsx itself, so
// a step that gains or loses its picture keeps the sentence honest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (f: string) => readFileSync(path.join(root, f), "utf8");

test("the guide's Settings line matches how many steps have a picture", () => {
  const steps = read("app/src/guide.tsx").split('<section className="card guide-step"').slice(1);
  assert.equal(steps.length, 8, "eight steps");
  const withPicture = steps.filter((s) => /<Pic[A-Z]\w* \/>/.test(s.split("</section>")[0])).length;
  assert.equal(withPicture, 6, "six steps have a picture");
  const zh = JSON.parse(read("i18n/ui.zh-CN.json")).guide.settings_help as string;
  const en = JSON.parse(read("i18n/ui.en.json")).guide.settings_help as string;
  if (withPicture < steps.length) {
    assert.doesNotMatch(zh, /每一步|每步|所有步骤/, zh);
    assert.doesNotMatch(en, /every step|each step|all steps/i, en);
    assert.match(zh, /主要步骤/);
    assert.match(en, /most steps/);
  }
});
