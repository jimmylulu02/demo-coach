// P6-1b: Settings → About links to Privacy, Disclaimer, Third-party notices and License. The pages show the
// docs/public files bundled at build time, in the UI language, as text (no HTML from the Markdown reaches the page),
// with a way back; links between the four pages stay in the app and web addresses are shown as text. Plus the public
// texts' release facts: the repository URL, no beta, unsigned without a signing claim, the same update-check wording
// in the README, the privacy notice and the About card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { Window } from "happy-dom";
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, next) {
    if (/\?raw$/.test(url) || /\.(css|svg|woff2|png)(\?inline)?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    const out = next(url, context);
    // as update-check.test.ts: the development preview's synthetic backend, no desktop app
    if (/\/src\/backend\.ts$/.test(new URL(url).pathname)) {
      const src = String(out.source);
      const want = /const preview\s*=\s*import\.meta\.env\?\.DEV\s*\?/;
      if (!want.test(src)) throw Error("backend.ts: the preview switch moved; update this test");
      return { ...out, source: src.replace(want, "const preview = true ?") };
    }
    if (/\/src\/[\w-]+\.tsx?$/.test(new URL(url).pathname) && out.source && /import\.meta\.env\.DEV\b/.test(String(out.source)))
      return { ...out, source: String(out.source).replace(/import\.meta\.env\.DEV\b/g, "true") };
    return out;
  },
});
const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const pkg = JSON.parse(read("app/package.json"));
const window = new Window({ url: "http://localhost/#/import", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  location: window.location,
  history: window.history,
  HTMLElement: window.HTMLElement,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  localStorage: window.localStorage,
  innerWidth: 1280,
  innerHeight: 900,
  addEventListener: window.addEventListener.bind(window),
  removeEventListener: window.removeEventListener.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(Date.now()), 16),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  __DC_APP_VERSION__: pkg.version,
});
window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang: "en", theme: "dark", imported: [], selected: {} }));
const { default: App } = await import("../src/App");
const { parse, inline, linkTarget, MAX_QUOTE_DEPTH } = await import("../src/legal-text");
const { LegalText } = await import("../src/legal");
const ui = { en: JSON.parse(read("i18n/ui.en.json")), "zh-CN": JSON.parse(read("i18n/ui.zh-CN.json")) };
type Lang = keyof typeof ui;
const DOCS = ["privacy", "disclaimer", "notices", "license"] as const;
const SOURCE = { privacy: "PRIVACY", disclaimer: "DISCLAIMER", notices: "THIRD_PARTY_NOTICES" } as const;

const host = window.document.createElement("div") as unknown as HTMLElement;
window.document.body.append(host as any);
const appRoot = createRoot(host);
const until = async (what: string, ok: () => boolean, tries = 300) => {
  for (let i = 0; i < tries && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(ok(), what);
};
const go = async (hash: string) =>
  act(async () => {
    window.history.pushState(null, "", "/" + hash);
    window.dispatchEvent(new window.PopStateEvent("popstate") as any);
  });
const langButton = (lang: Lang) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === (lang === "en" ? "English" : "中文"));
// The first heading of a Markdown file, as the page shows it (bold and code marks dropped).
const title = (file: string) => read(file).match(/^# (.+)$/m)![1].replace(/[*`]/g, "");

test("About links to the four pages; each shows its docs/public text in the UI language with a way back", async () => {
  await act(async () => appRoot.render(createElement(App)));
  await until("the app", () => !!host.querySelector(".side"));
  for (const lang of ["en", "zh-CN"] as const) {
    const t = ui[lang].legal;
    await go("#/settings");
    await until("Settings", () => !!langButton(lang));
    await act(async () => (langButton(lang) as HTMLElement).click());
    await until(`About links in ${lang}`, () => host.querySelector("#about .legal-links")?.textContent?.includes(t.privacy) ?? false);
    const links = [...host.querySelectorAll("#about .legal-links a")] as HTMLAnchorElement[];
    assert.deepEqual(links.map((a) => [a.textContent, a.getAttribute("href")]), DOCS.map((d) => [t[d], `#/legal/${d}`]));
    // the Riot sentences stay in the About card
    assert.ok(host.querySelector("#about")!.textContent!.includes(ui[lang].settings.legal));
    for (const doc of DOCS) {
      await act(async () => (host.querySelector(`#about .legal-links a[href="#/legal/${doc}"]`) as HTMLElement).click());
      await until(`${doc} in ${lang}`, () => host.querySelector(`.legal-page[data-legal="${doc}"] .legal-doc`) !== null);
      const page = host.querySelector(".legal-page")!;
      const text = page.textContent!;
      if (doc === "license") {
        assert.ok(text.includes(t.license_intro));
        assert.match(text, /Apache License\s+Version 2\.0, January 2004/);
        assert.ok(text.includes("Copyright © 2026 Demo Coach for Valorant contributors"));
      } else {
        const file = `docs/public/${SOURCE[doc]}.${lang}.md`;
        assert.equal(page.querySelector("h1")?.textContent, title(file), file);
      }
      if (doc === "notices") {
        assert.ok(page.querySelectorAll(".legal-table tbody tr").length > 400, "the component table");
        assert.ok([...page.querySelectorAll("button")].some((b) => b.textContent === t.full_texts_show));
      }
      // text only: no HTML comment text, no element the Markdown could have brought in
      assert.doesNotMatch(text, /<!--|-->|\{\{REPO_URL\}\}|<script|<img/);
      assert.equal(page.querySelectorAll("script, img, iframe, style").length, 0);
      // a way back and the four tabs, current one marked; keyboard reachable as links
      const back = page.querySelector("a.legal-back") as HTMLAnchorElement;
      assert.equal(back.getAttribute("href"), "#/settings#about");
      assert.ok(back.textContent!.includes(t.back));
      const tabs = [...page.querySelectorAll(".legal-tabs a")];
      assert.equal(tabs.length, 4);
      assert.deepEqual(tabs.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("href")), [`#/legal/${doc}`]);
      assert.equal(page.querySelector(".legal-doc")!.getAttribute("lang"), lang);
      await act(async () => (back as HTMLElement).click());
      await until("back in Settings", () => !!host.querySelector("#about .legal-links"));
    }
  }
  // an unknown page goes back to Settings
  await go("#/legal/nothing");
  await until("unknown page → Settings", () => !!host.querySelector("#about") && !host.querySelector(".legal-page"));
});

test("the full license texts open on request (their own chunk), in the notices page", async () => {
  await go("#/legal/notices");
  await until("notices", () => !!host.querySelector('.legal-page[data-legal="notices"]'));
  const labels = [ui.en.legal.full_texts_show, ui["zh-CN"].legal.full_texts_show];
  assert.equal(host.querySelector(".legal-full"), null, "not loaded before the press");
  const show = [...host.querySelectorAll(".legal-page button")].find((b) => labels.includes(b.textContent!))!;
  await act(async () => (show as HTMLElement).click());
  await until("full texts", () => !!host.querySelector(".legal-full pre"));
  assert.equal(host.querySelector(".legal-full pre")!.textContent, read("docs/public/THIRD_PARTY_LICENSES.txt"));
  // P6-1b-fix: the button is gone, so keyboard focus moves to the new text region, not back to the page
  await until("focus on the full texts", () => window.document.activeElement === (host.querySelector(".legal-full pre") as any));
  assert.match(read("app/src/legal.tsx"), /import\("\.\.\/\.\.\/docs\/public\/THIRD_PARTY_LICENSES\.txt\?raw"\)/);
});

test("the Markdown reader keeps text as text: HTML stays visible, comments vanish, links map to pages or plain URLs", () => {
  const md = [
    "# Title <b>bold?</b>",
    "<!-- hidden note -->",
    "<script>alert(1)</script> and <img src=x onerror=alert(1)>",
    "",
    "- **Bold** with `code` and [Privacy](PRIVACY.en.md), [site](https://example.org/a_b) and [https://x.org](https://x.org)",
    "- [mail](mailto:someone@example.org) [anchor](#faq)",
    "",
    "| A | B |",
    "|---|---|",
    "| 1 \\| one | [License](LICENSE) |",
    "",
    "```",
    "<pre>raw</pre>",
    "```",
  ].join("\n");
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LegalText, { md })));
  assert.doesNotMatch(html, /<script|<img|<b>|hidden note|<pre>raw/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<h1>Title &lt;b&gt;bold\?&lt;\/b&gt;<\/h1>/);
  assert.match(html, /<strong>Bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="\/legal\/privacy"[^>]*>Privacy<\/a>/);
  assert.match(html, /site \(<span class="legal-url">https:\/\/example\.org\/a_b<\/span>\)/);
  assert.match(html, /<span class="legal-url">https:\/\/x\.org<\/span>/);
  assert.doesNotMatch(html, /href="(mailto|https?|#faq)/, "only the four pages are links");
  assert.match(html, /<td>1 \| one<\/td>/);
  assert.match(html, /<a href="\/legal\/license"[^>]*>License<\/a>/);
  assert.match(html, /<pre class="legal-pre">&lt;pre&gt;raw&lt;\/pre&gt;<\/pre>/);
  assert.deepEqual(linkTarget("THIRD_PARTY_LIST.md"), { doc: "notices" });
  assert.deepEqual(linkTarget("DISCLAIMER.zh-CN.md"), { doc: "disclaimer" });
  assert.equal(linkTarget("README.md"), null);
  assert.deepEqual(inline("a_b_c"), [{ t: "text", v: "a_b_c" }], "snake_case is not italic");
  // every construct the bundled files use parses into blocks the page knows
  for (const f of ["PRIVACY", "DISCLAIMER", "THIRD_PARTY_NOTICES"])
    for (const lang of ["en", "zh-CN"]) {
      const blocks = parse(read(`docs/public/${f}.${lang}.md`));
      assert.ok(blocks.length > 3 && blocks[0].t === "h", f + lang);
    }
  // the page never sets HTML directly
  for (const f of ["legal.tsx", "legal-text.ts"]) assert.doesNotMatch(read(`app/src/${f}`), /dangerouslySetInnerHTML|innerHTML/);
});

test("public texts: repository URL filled, no beta, unsigned without a signing claim, no unowned P6-1 notes", () => {
  const dir = new URL("docs/public/", root);
  const files = readdirSync(dir).filter((f) => /\.md$/.test(f) && f !== "INDEX.md" && f !== "THIRD_PARTY_LIST.md");
  assert.ok(!existsSync(new URL("BETA_INVITE.en.md", dir)) && !existsSync(new URL("BETA_INVITE.zh-CN.md", dir)), "beta invite removed");
  for (const f of files) {
    const s = read(`docs/public/${f}`);
    assert.doesNotMatch(s, /\{\{(REPO_URL|COMPONENT|URL|LICENSE|UNSIGNED|SIGNING_STATUS)[^}]*\}\}/, f);
    if (f !== "RELEASE_NOTES_TEMPLATE.md") assert.doesNotMatch(s, /\{\{VRFKIT_VERSION\}\}/, f);
    assert.doesNotMatch(s, /\bbeta\b|内测/i, f);
    assert.doesNotMatch(s, /applied for|has applied|申请免费|已经申请/i, f);
    // every open note names the step that owns it
    for (const c of s.match(/<!--[\s\S]*?-->/g) ?? []) assert.doesNotMatch(c, /P6-1(?![a-d])|PLACEHOLDER|占位/, `${f}: ${c.slice(0, 80)}`);
  }
  // the app shows these as they are (src/legal.tsx): nothing to fill in is left, in a release candidate either
  for (const f of ["PRIVACY.en.md", "PRIVACY.zh-CN.md", "DISCLAIMER.en.md", "DISCLAIMER.zh-CN.md", "THIRD_PARTY_NOTICES.en.md", "THIRD_PARTY_NOTICES.zh-CN.md"])
    assert.doesNotMatch(read(`docs/public/${f}`), /\{\{/, f);
  const version: string = JSON.parse(read("app/src-tauri/tauri.conf.json")).version;
  for (const lang of ["en", "zh-CN"]) {
    const readme = read(`docs/public/README.${lang}.md`);
    assert.ok(readme.includes("https://github.com/jimmylulu02/demo-coach/releases/latest"));
    for (const n of [1, 2, 3, 4, 5]) assert.match(readme, new RegExp(`\\]\\(screenshots/0${n}-[a-z-]+\\.png\\)`));
    assert.match(readme, lang === "en" ? /not code-signed/ : /没有代码签名/);
    assert.match(readme, lang === "en" ? /Windows 10 or Windows 11/ : /Windows 10 或 Windows 11/);
    assert.match(readme, /WebView2/);
    assert.match(readme, lang === "en" ? /about 70 MB for the app/ : /App 本身约 70 MB/);
    // what a player reads: no claim of a Windows test while the reminder to add it after the real test is open, and
    // the claim once it is gone; a final version has no open release step and no "not released" notice left
    const seen = readme.replace(/<!--[\s\S]*?-->/g, "");
    const reminder = /<!-- P6-1d[:：][^>]*Windows 11/.test(readme);
    assert.equal(/Tested on Windows 1[01]|在 Windows 1[01][^。]*上测试/.test(seen), !reminder, `${lang}: the Windows test claim and its reminder`);
    if (!version.includes("-")) {
      assert.doesNotMatch(readme, /<!--[^>]*P6-1d/, `${lang}: an open release step`);
      assert.doesNotMatch(seen, /Not released yet|还没有发布/, lang);
    }
    // P6-1c: the build section is written for the public repository's layout and no longer waits for P6-1c
    assert.doesNotMatch(readme, /P6-1c/);
    const build = readme.slice(readme.indexOf(lang === "en" ? "## Build from source" : "## 从源代码构建"), readme.indexOf(lang === "en" ? "## License" : "## 许可证"));
    for (const n of ["vrf-coach/app/.nvmrc", "Rust 1.86.0", "Xcode 16.2", "run.mjs setup", "run.mjs tauri build --bundles nsis -- --locked", "`VRF_COACH_HOME`",
      "vrf-coach/scripts/vrfkit.lock", "`DC_RIOT_IMAGES=0`", "ci.mjs all", "third-party.mjs", "](vrf-coach/app/README.md)"])
      assert.ok(build.includes(n), `${lang}: ${n}`);
    // the default replay cache is inside the identifier folder the uninstaller's "Delete the application data" removes
    assert.match(readme, /%LOCALAPPDATA%\\io\.github\.jimmylulu02\.democoach`/);
    // P6-1c-fix (D2): %LOCALAPPDATA%\vrf-coach is the build folder's default; the players' part never names it
    const players = readme.slice(0, readme.indexOf(lang === "en" ? "## Build from source" : "## 从源代码构建"));
    assert.ok(players.length > 1000);
    assert.doesNotMatch(players, /%LOCALAPPDATA%\\vrf-coach/, "no old cache path for players");
    // P6-1c-fix (C4, D2, D3): Windows long paths, the macOS SDK, where VRF_COACH_HOME is by default, no updater files
    for (const n of ["git config --global core.longpaths true", "`SDKROOT`", "`%LOCALAPPDATA%\\vrf-coach`", "`~/.vrf-coach`"]) assert.ok(build.includes(n), `${lang}: ${n}`);
    assert.match(build, lang === "en" ? /not signed and do not produce updater files\./ : /没有签名，也不会生成更新文件。/);
  }
  // P6-1c-fix (C1-C3, D4): the app README's commands exist and say what they need
  const appReadme = read("app/README.md");
  const scripts = Object.keys(JSON.parse(read("app/package.json")).scripts);
  assert.deepEqual(scripts.sort(), ["build", "dev", "setup", "tauri", "test"]);
  for (const m of appReadme.matchAll(/npm run ([a-z-]+)/g)) assert.ok(scripts.includes(m[1]), `npm run ${m[1]} does not exist`);
  assert.match(appReadme, /`setup`, `dev`, `test`, `build` and `tauri` are also available as `npm run <name>`/);
  assert.ok(appReadme.includes("npm run tauri -- build --bundles nsis -- --locked"));
  assert.match(appReadme, /set these folders and\s+`VRF_COACH_REPO` for a shell\. Source the script for your platform before running `rust-test`/);
  assert.match(appReadme, /under `\.\.\/docs\/public\/` \(not the copies at the repository root\)/);
  assert.match(appReadme, /cargo \+1\.86\.0 fetch --locked/);
  assert.ok(appReadme.includes("export SDKROOT=$(xcrun --sdk macosx --show-sdk-path)"));
  assert.doesNotMatch(appReadme, /tauri\.release\.conf\.json/, "no release config file any more");
  // P6-1c-fix (D7): the notices point to the full license texts; a space keeps 。 out of the NSIS link in Chinese
  assert.ok(read("docs/public/THIRD_PARTY_NOTICES.en.md").includes("The full license texts for the components listed above are in `THIRD_PARTY_LICENSES.txt`."));
  const noticesZh = read("docs/public/THIRD_PARTY_NOTICES.zh-CN.md");
  assert.ok(noticesZh.includes("上述组件的许可证全文收在 `THIRD_PARTY_LICENSES.txt` 里。"));
  assert.doesNotMatch(noticesZh, /https:\/\/\S*[^\s]。/, "no URL runs into 。");
  for (const n of [1, 2, 3, 4, 5]) {
    const png = readdirSync(new URL("screenshots/", dir)).find((f) => f.startsWith(`0${n}-`))!;
    const buf = readFileSync(new URL(`screenshots/${png}`, dir));
    assert.equal(buf.readUInt32BE(16), 1280, png);
    assert.equal(buf.readUInt32BE(20), 800, png);
    assert.ok(buf.length <= 400 * 1024, `${png}: ${buf.length} bytes`);
  }
});

test("the update check reads the same in the README, the privacy notice, the release notes and the About card", () => {
  const en = [read("docs/public/README.en.md"), read("docs/public/PRIVACY.en.md"), read("docs/public/RELEASE_NOTES_v1.0.0.md"), ui.en.update.privacy];
  const zh = [read("docs/public/README.zh-CN.md"), read("docs/public/PRIVACY.zh-CN.md"), read("docs/public/RELEASE_NOTES_v1.0.0.md"), ui["zh-CN"].update.privacy];
  for (const s of en) {
    assert.match(s, /GitHub Releases/);
    assert.match(s, /(redirect|pass that request on|pass the request on)[^.]*download servers/);
    assert.match(s, /IP address and the time/);
    assert.match(s, /Install and restart/);
  }
  for (const s of zh) {
    assert.match(s, /GitHub Releases/);
    assert.match(s, /转到[^。]*下载服务器/);
    assert.match(s, /IP 地址和(请求)?时间/);
    assert.match(s, /安装并重启/);
  }
  // Windows PDF export is local
  assert.match(read("docs/public/PRIVACY.en.md"), /PDF export is made on your computer[^.]*WebView2[^.]*nothing is sent/);
  assert.match(read("docs/public/PRIVACY.zh-CN.md"), /导出 PDF 时[^。]*WebView2[^。]*不发送任何东西/);
});

test("P6-1b acceptance: the default replay cache lives in the app's own local data folder (removed on uninstall with the tick)", () => {
  const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
  const at = main.indexOf("fn cache_path<R: Runtime>");
  const body = main.slice(at, main.indexOf("\n}\n", at));
  assert.match(body, /settings\["cache"\]/, "a folder chosen in Settings still wins");
  assert.match(body, /\.app_local_data_dir\(\)/);
  assert.match(body, /\.join\("cache"\)/);
  assert.doesNotMatch(body, /vrf-coach|home_dir\(\)/, "not the old shared folder");
  const notes = readFileSync(new URL("../../docs/public/RELEASE_NOTES_v1.0.0.md", import.meta.url), "utf8");
  assert.doesNotMatch(notes, /vrf-coach\\cache/);
});

test("P6-1b-fix: quotes nest at most MAX_QUOTE_DEPTH deep; deeper text stays a plain paragraph and nothing overflows", () => {
  assert.equal(MAX_QUOTE_DEPTH, 20);
  // the review's probe: 12,000 nested quote marks used to throw RangeError
  const deep = parse(">".repeat(12000) + " deep text");
  let depth = 0;
  let b: any = deep[0];
  while (b?.t === "quote") (depth++, (b = b.c[0]));
  assert.equal(depth, MAX_QUOTE_DEPTH);
  assert.equal(b.t, "p");
  assert.match(b.c[0].v, /deep text$/);
  assert.doesNotThrow(() => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LegalText, { md: ">".repeat(12000) + " x" }))));
  // ordinary quotes are untouched
  assert.deepEqual(parse("> a\n>> b"), [{ t: "quote", c: [{ t: "p", c: [{ t: "text", v: "a" }] }, { t: "quote", c: [{ t: "p", c: [{ t: "text", v: "b" }] }] }] }]);
});

test("P6-1b-fix: README FAQ, uninstall wording, signatures, guide text and notices locations say what the code does", () => {
  const en = read("docs/public/README.en.md");
  const zh = read("docs/public/README.zh-CN.md");
  const notes = read("docs/public/RELEASE_NOTES_v1.0.0.md");
  // FAQ: not "the only data that leaves"; the update check is named
  assert.doesNotMatch(en, /The only data that ever leaves it/);
  assert.doesNotMatch(zh, /唯一可能离开你电脑的数据/);
  assert.match(en, /No match data leaves it unless you approve an optional AI coach request[^.]*; pressing \*\*Check for updates\*\* asks GitHub Releases/);
  assert.match(zh, /否则不会有任何比赛数据离开你的电脑；点\*\*检查更新\*\*时会向 GitHub Releases 问一次最新版本/);
  // uninstall: the tick deletes the two identifier folders whole, nothing outside them
  const folders = [/%APPDATA%\\io\.github\.jimmylulu02\.democoach/, /%LOCALAPPDATA%\\io\.github\.jimmylulu02\.democoach/];
  for (const [s, whole, outside, chosen] of [
    [en, /with everything inside them/, /Nothing outside these two folders is deleted/, /a cache folder you chose inside them or reports you exported into them/],
    [zh, /连同里面的一切删掉/, /这两个文件夹以外的东西都不会删/, /选在这两个文件夹里面的缓存文件夹、导出到里面的报告/],
    [notes, /with everything in them/, /Nothing outside these two folders is deleted/, /a cache folder you chose inside them, reports you exported into them/],
    [notes, /连同里面的一切删掉/, /这两个文件夹以外的东西都不会删/, /选在里面的缓存文件夹、导出到里面的报告/],
  ] as const) {
    for (const f of folders) assert.match(s, f);
    assert.match(s, whole);
    assert.match(s, outside);
    assert.match(s, chosen);
  }
  for (const s of [en, zh, notes]) assert.doesNotMatch(s, /never deletes it|is never removed|永远不会删/);
  // the P6-1d check covers markers and exports inside and outside the folders, with and without the tick
  // the reminder to check this on Windows stays in both languages until the test is done (the final version has none)
  const open = [
    /<!-- P6-1d: check on Windows that the uninstaller[^>]*marker file and an exported report inside and outside the two folders[^>]*with and without the tick/.test(en),
    /<!-- P6-1d：在 Windows 上核对卸载后[^>]*标记文件[^>]*勾选和不勾选各卸载一次/.test(zh),
  ];
  assert.equal(open[0], open[1], "the uninstall reminder is open in one language only");
  if (JSON.parse(read("app/src-tauri/tauri.conf.json")).version.includes("-")) assert.ok(open[0], "a release candidate still has it");
  // one Credential Manager entry per provider
  assert.match(en, /remove every entry whose name ends in `io\.github\.jimmylulu02\.democoach` \(one for each AI provider/);
  assert.match(zh, /删掉所有名称以 `io\.github\.jimmylulu02\.democoach` 结尾的项/);
  // the button is called 清空缓存 in the app
  assert.equal(ui["zh-CN"].settings.cache_clear, "清空缓存");
  assert.match(zh, /点\*\*清空缓存\*\*/);
  assert.doesNotMatch(zh, /清除缓存/);
  // install step 3 warns about SmartScreen
  assert.match(en, /^3\. Run it \(version 1\.0 is unsigned, so Windows SmartScreen will warn/m);
  assert.match(zh, /^3\. 运行安装（1\.0 版没有代码签名，Windows SmartScreen 会弹出警告/m);
  // the update's release signature is not Windows code signing
  for (const s of [read("docs/public/PRIVACY.en.md"), notes]) assert.match(s, /release signature[^.]*\(separate from Windows code signing\)/);
  for (const s of [read("docs/public/PRIVACY.zh-CN.md"), notes]) assert.match(s, /发布签名（与 Windows 代码签名不同）/);
  assert.match(ui.en.update.error.signature, /release signature check/);
  assert.match(ui["zh-CN"].update.error.signature, /发布签名校验/);
  // the guide: the combined report combines every eligible match by itself; ticking 2-5 is the merged assessment
  assert.match(ui.en.settings.guide.combined, /all eligible matches combined automatically[^;]*; inside it, tick 2–5 matches for a merged team assessment/);
  assert.match(ui["zh-CN"].settings.guide.combined, /自动合并你的全部有效对局[^；]*；页内还可以勾 2–5 场看合并后的团队配合评估/);
  // where each license file is: installed folder vs repository; vrfkit's come from its source; the font file names
  for (const [lang, notInRepo, font] of [
    ["en", /vrfkit's `LICENSE` and `NOTICE\.md` are not stored there: the build copies them from vrfkit's source/, /`vrf-coach\/app\/src\/assets\/fonts\/OFL\.txt` in the repository; the installer names it `ChakraPetch-OFL\.txt`/],
    ["zh-CN", /vrfkit 的 `LICENSE` 和 `NOTICE\.md` 不存放在仓库里：构建时从 vrfkit 的源代码复制进安装包/, /字体许可证在仓库里是 `vrf-coach\/app\/src\/assets\/fonts\/OFL\.txt`，安装后叫 `ChakraPetch-OFL\.txt`/],
  ] as const) {
    const md = read(`docs/public/THIRD_PARTY_NOTICES.${lang}.md`);
    assert.match(md, notInRepo);
    assert.match(md, font);
    assert.doesNotMatch(md, /and are in the source repository\.|也都在源代码仓库里/);
    // file names are links the in-app page follows
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LegalText, { md })));
    assert.match(html, /<a href="\/legal\/license"[^>]*>LICENSE<\/a>/);
    assert.match(html, /<a href="\/legal\/license"[^>]*>NOTICE<\/a>/);
    assert.match(html, /<a href="\/legal\/disclaimer"[^>]*>/);
    assert.match(html, /<a href="\/legal\/notices"[^>]*>THIRD_PARTY_LICENSES\.txt<\/a>/);
  }
});
