// POL-1b (handoff/POL-1b-guide-keymoments-impl.md item 5.2): the support contact lives in one place in the App
// (app/src/support.json, imported through support.ts; fix 1: strict JSON that the release gate and the public sync
// parse too). The README "Feedback" sections (zh / en) and the PRIVACY contact lines link the GitHub feedback form,
// keep "don't attach .vrf files" and name exactly support.json's address; no other App file or UI string carries an
// address. Settings → Support & feedback (side-marks.test.ts) shows what support.json holds.
// POL-1c (user 2026-12-18): "email" is null while there is no mailbox; then the four texts name no address at all. The
// same checks run on fixtures with a mailbox set, so adding one later is checked the same way.
// POL-1c fix 1 (Sol S2): nothing here assumes which state support.json is in. The committed files are checked in their
// own state and a fixture covers the other one (null: a test mailbox added; set: the mailbox taken out), so adding or
// removing a mailbox is a data-only edit (support.json and the four texts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FEEDBACK_FORM, SUPPORT_EMAIL } from "../src/support";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (f: string) => readFileSync(path.join(root, f), "utf8");
const MAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** A mailbox for the "set" state, built at run time (this file ships; the public scan allows no address while
 *  support.json holds none). */
const TEST_MAIL = ["help", "democoach.dev"].join("@");
/** The text of a "## " section, up to the next one. */
const section = (md: string, heading: string) => {
  const at = md.indexOf(`\n## ${heading}\n`);
  assert.ok(at >= 0, `no section ${heading}`);
  const next = md.indexOf("\n## ", at + 4);
  return md.slice(at, next < 0 ? undefined : next);
};
const { addressProblem, parseSupport, supportProblem, FEEDBACK_FORM_URL } = await import(String(new URL("../scripts/support-address.mjs", import.meta.url)));

test("support.json holds no address or a usable one, and the public repository's feedback form; support.ts only re-exports them", () => {
  const parsed = parseSupport(read("app/src/support.json"));
  assert.deepEqual(parsed, { email: SUPPORT_EMAIL, form: FEEDBACK_FORM }, "the gate's and the sync's parser read what the App shows");
  assert.equal(FEEDBACK_FORM, FEEDBACK_FORM_URL);
  assert.equal(FEEDBACK_FORM_URL, "https://github.com/jimmylulu02/demo-coach/issues/new/choose");
  // POL-1c: null (no mailbox) is the normal state; a string must be an address. A placeholder on a reserved domain is
  // refused by the tag gate (release.test.ts), not here: a development copy may hold a test mailbox.
  assert.ok(SUPPORT_EMAIL === null || addressProblem(SUPPORT_EMAIL) === null, String(SUPPORT_EMAIL && addressProblem(SUPPORT_EMAIL)));
  assert.doesNotMatch(read("app/src/support.ts"), /@|https?:/, "support.ts holds no address or link of its own");
});

test("POL-1c: parseSupport takes \"email\" as null or a string and nothing else", () => {
  const form = "https://x";
  assert.deepEqual(parseSupport(JSON.stringify({ email: null, form })), { email: null, form });
  assert.deepEqual(parseSupport(JSON.stringify({ email: TEST_MAIL, form })), { email: TEST_MAIL, form });
  // an empty string parses, but the gate refuses it as no address
  assert.deepEqual(parseSupport(JSON.stringify({ email: "", form })), { email: "", form });
  assert.equal(supportProblem(""), "not an e-mail address");
  for (const [why, text, message] of [
    ["a number", JSON.stringify({ email: 0, form }), /must be a string or null/],
    ["false", JSON.stringify({ email: false, form }), /must be a string or null/],
    ["a list", JSON.stringify({ email: [TEST_MAIL], form }), /must be a string or null/],
    ["an object", JSON.stringify({ email: {}, form }), /must be a string or null/],
    ["a null form", JSON.stringify({ email: null, form: null }), /must be a string or null \(no mailbox\) and "form" a string/],
    ["no email key", JSON.stringify({ form }), /exactly the keys "email" and "form"/],
    ["a second email", `{ "email": null, "email": "${TEST_MAIL}", "form": "${form}" }`, /names "email" more than once/],
    // POL-1c fix 1 (Sol S1): a key spelled with escapes is a second "email" JSON.parse reads; no escape is accepted
    ["an escaped second email", `{ "email": null, "\\u0065mail": "${TEST_MAIL}", "form": "${form}" }`, /holds a backslash escape/],
    ["an escaped email after a string", `{ "email": "${TEST_MAIL}", "form": "${form}", "\\u0065mail": null }`, /holds a backslash escape/],
    ["an escape in a value", `{ "email": null, "form": "https:\\/\\/x" }`, /holds a backslash escape/],
  ] as const)
    assert.match(String(parseSupport(text).error), message, why);
});

// Neon N2: a bare URL right before full-width punctuation becomes a broken link on GitHub; the form is a Markdown link
const formLinks = (text: string) => {
  const all = text.split(FEEDBACK_FORM).length - 1;
  const linked = text.split(`](${FEEDBACK_FORM})`).length - 1;
  return { all, linked };
};
const README = [
  ["docs/public/README.zh-CN.md", "反馈和问题", /不要附 `\.vrf` 文件/],
  ["docs/public/README.en.md", "Feedback and bugs", /[Dd]on't attach `\.vrf` files/],
] as const;
/** POL-1c fix 1 (Neon N4): every place that says the form is public also says not to post personal details. */
const PERSONAL = /不要(在那里)?写个人信息|[Dd]on't post personal details/;
const PRIVACY = [
  ["docs/public/PRIVACY.zh-CN.md", /反馈表是公开的/],
  ["docs/public/PRIVACY.en.md", /The form is public/],
] as const;
/** What is wrong with a README "Feedback" section for the support address `mail` (null: no mailbox). */
function readmeProblems(s: string, mail: string | null, vrf: RegExp) {
  const out: string[] = [];
  if (!s.includes(FEEDBACK_FORM)) out.push("no feedback form");
  if (JSON.stringify(formLinks(s)) !== JSON.stringify({ all: 1, linked: 1 })) out.push("the form is not one Markdown link");
  if (!vrf.test(s)) out.push("no .vrf warning");
  if (!PERSONAL.test(s)) out.push("no personal-details warning");
  if (mail !== null && !s.includes(mail)) out.push("no support address");
  const mails = [...new Set(s.match(MAIL))];
  if (JSON.stringify(mails) !== JSON.stringify(mail === null ? [] : [mail])) out.push(`other addresses: ${mails.length}`);
  return out;
}
/** What is wrong with a PRIVACY text's contact line for the support address `mail` (null: no mailbox). */
function privacyProblems(text: string, mail: string | null, publicNote: RegExp) {
  const line = text.split("\n").find((l) => l.includes(FEEDBACK_FORM));
  if (!line) return ["no feedback form"];
  const out: string[] = [];
  if (mail !== null && !line.includes(mail)) out.push("no support address on the contact line");
  if (mail === null && !publicNote.test(line)) out.push("the form-only contact line does not say the form is public");
  if (!PERSONAL.test(line)) out.push("no personal-details warning");
  if (JSON.stringify(formLinks(text)) !== JSON.stringify({ all: 1, linked: 1 })) out.push("the form is not one Markdown link");
  const mails = [...new Set(text.match(MAIL))];
  if (JSON.stringify(mails) !== JSON.stringify(mail === null ? [] : [mail])) out.push(`other addresses: ${mails.length}`);
  return out;
}
/** The text with a mailbox named right before the form's link (a fixture of the "set" state, as DESIGN 7.5 says to
 *  add one). */
const withMailbox = (text: string, mail: string) => {
  const at = text.indexOf("[GitHub");
  assert.ok(at >= 0, "the form's link text");
  return `${text.slice(0, at)}${mail} ${text.slice(at)}`;
};
/** The committed text and a fixture of the other state: `{ set, mail, none }` with `set` naming `mail` and `none`
 *  naming no address. As committed with no mailbox, `set` is the fixture (a test mailbox added); with a mailbox,
 *  `none` is (the mailbox taken out). */
const bothStates = (text: string) =>
  SUPPORT_EMAIL === null
    ? { none: text, set: withMailbox(text, TEST_MAIL), mail: TEST_MAIL }
    : { none: text.split(`${SUPPORT_EMAIL} `).join("").split(SUPPORT_EMAIL).join(""), set: text, mail: SUPPORT_EMAIL };

test("README zh / en 'Feedback' sections name exactly support.json's address (none while it is null), link the feedback form and keep the .vrf warning", () => {
  for (const [file, heading, vrf] of README) {
    const s = section(read(file), heading);
    assert.deepEqual(readmeProblems(s, SUPPORT_EMAIL, vrf), [], `${file}: as committed`);
    // POL-1c: both states hold the same rules (fix 1: whichever is committed, the other is a fixture)
    const { none, set, mail } = bothStates(s);
    assert.deepEqual(readmeProblems(set, mail, vrf), [], `${file}: with a mailbox set`);
    assert.deepEqual(readmeProblems(none, null, vrf), [], `${file}: with no mailbox`);
    assert.deepEqual(readmeProblems(set, null, vrf), ["other addresses: 1"], `${file}: no address while support.json holds none`);
    assert.deepEqual(readmeProblems(none, mail, vrf), ["no support address", "other addresses: 0"], `${file}: a set mailbox must be named`);
  }
});

test("PRIVACY zh / en contact lines link the feedback form, name exactly support.json's address (none while it is null) and say the form is public", () => {
  for (const [file, publicNote] of PRIVACY) {
    const text = read(file);
    assert.deepEqual(privacyProblems(text, SUPPORT_EMAIL, publicNote), [], `${file}: as committed`);
    const { none, set, mail } = bothStates(text);
    assert.deepEqual(privacyProblems(set, mail, publicNote), [], `${file}: with a mailbox set`);
    assert.deepEqual(privacyProblems(none, null, publicNote), [], `${file}: with no mailbox`);
    assert.deepEqual(privacyProblems(set, null, publicNote), ["other addresses: 1"], `${file}: no address while support.json holds none`);
    assert.deepEqual(privacyProblems(none, mail, publicNote), ["no support address on the contact line", "other addresses: 0"], `${file}: a set mailbox must be named`);
    assert.match(privacyProblems(none.replace(publicNote, "x"), null, publicNote).join(), /does not say the form is public/);
  }
});

test("POL-1c fix 1: the card's form-only note (zh / en) says the form is public, not to post personal details and not to attach .vrf files", () => {
  for (const [file, publicNote, vrf] of [
    ["i18n/ui.zh-CN.json", /反馈表是公开的/, /不要附 \.vrf/],
    ["i18n/ui.en.json", /The form is public/, /\.vrf replay files/],
  ] as const) {
    const note: string = JSON.parse(read(file)).settings.support.privacy_form;
    assert.match(note, publicNote, file);
    assert.match(note, PERSONAL, file);
    assert.match(note, vrf, file);
  }
  // the warning check itself: a text without it is caught
  const [file, heading, vrf] = README[1];
  assert.deepEqual(readmeProblems(section(read(file), heading).replace(PERSONAL, "x"), SUPPORT_EMAIL, vrf), ["no personal-details warning"]);
});

test("no other App source file or UI string carries an e-mail address", () => {
  const walk = (dir: string): string[] =>
    readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ts|tsx|json|css|html)$/.test(e.name) ? [path.join(dir, e.name)] : [],
    );
  const hits = [...walk("app/src"), "i18n/ui.zh-CN.json", "i18n/ui.en.json"]
    .filter((f) => !f.endsWith(path.join("app", "src", "support.json")))
    .flatMap((f) => (read(f).match(MAIL) ?? []).map((m) => `${f}: ${m}`));
  assert.deepEqual(hits, []);
});

test("the in-app privacy page shows the feedback form's address next to its label (legal-text renders the link)", async () => {
  const { parse, linkTarget } = await import("../src/legal-text");
  const links: { href: string }[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") {
      if ((x as { t?: string }).t === "link") links.push(x as { href: string });
      Object.values(x).forEach(walk);
    }
  };
  for (const file of ["docs/public/PRIVACY.zh-CN.md", "docs/public/PRIVACY.en.md"]) {
    links.length = 0;
    walk(parse(read(file)));
    const form = links.filter((l) => l.href === FEEDBACK_FORM);
    assert.equal(form.length, 1, `${file}: one link to the form`);
    assert.deepEqual(linkTarget(FEEDBACK_FORM), { url: FEEDBACK_FORM }, "shown as copyable text after its label");
  }
});
