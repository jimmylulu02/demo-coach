import i18next from "i18next";
import uiEn from "../../i18n/ui.en.json";
import uiZh from "../../i18n/ui.zh-CN.json";
import problemsEn from "../../i18n/problems.en.json";
import problemsZh from "../../i18n/problems.zh-CN.json";
import tacticsEn from "../../i18n/tactics.en.json";
import tacticsZh from "../../i18n/tactics.zh-CN.json";
import teamworkEn from "../../i18n/teamwork.en.json";
import teamworkZh from "../../i18n/teamwork.zh-CN.json";
export type Lang = "zh-CN" | "en";
export const resources = {
  en: {
    // One source for UI strings: i18n/ui.*.json (P5-3; tests/ui-source.test.ts).
    ui: uiEn,
    problems: problemsEn,
    tactics: tacticsEn,
    teamwork: teamworkEn,
  },
  "zh-CN": {
    ui: uiZh,
    problems: problemsZh,
    tactics: tacticsZh,
    teamwork: teamworkZh,
  },
};
void i18next.init({
  resources,
  showSupportNotice: false,
  lng: "zh-CN",
  fallbackLng: false,
  defaultNS: "ui",
  ns: ["ui", "problems", "tactics", "teamwork"],
  interpolation: { escapeValue: false },
});
export function template(
  data: unknown,
  key: string,
  vars: Record<string, unknown> = {},
): string {
  let node: unknown = data;
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object" || !(part in node))
      throw Error(`Missing text key: ${key}`);
    node = (node as Record<string, unknown>)[part];
  }
  if (typeof node !== "string") throw Error(`Not a template: ${key}`);
  const result = node.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => {
    if (!(name in vars)) throw Error(`${key}: missing variable ${name}`);
    return String(vars[name]);
  });
  if (result.includes("{{") || result.includes("}}"))
    throw Error(`${key}: leftover placeholder`);
  return result;
}
// English count nouns (TA-3f TA4_COUNT_KEYS): a template keeps "{{n}} times"; when that count is 1 the noun
// after the placeholder becomes singular. Only nouns written right after a placeholder change.
export const COUNT_NOUNS: Record<string, string> = {
  times: "time",
  rounds: "round",
  deaths: "death",
  entries: "entry",
  kills: "kill",
  matches: "match",
  hits: "hit", // TA-4 fix 1 (Neon S1): "of 1 hits", "First in: 1 of the team's 1 hits"
};
const COUNT_NOUN = new RegExp(
  `(\\{\\{\\s*(\\w+)\\s*\\}\\}) (${Object.keys(COUNT_NOUNS).join("|")})\\b`,
  "g",
);
export function countNouns(tpl: string, vars: Record<string, unknown>): string {
  return tpl.replace(COUNT_NOUN, (all, ph, name, noun) =>
    String(vars[name]) === "1" ? `${ph} ${COUNT_NOUNS[noun]}` : all,
  );
}
// The Chinese spacing rule of the frozen copy (tests/test_teamwork_texts.py zh_space), applied to the
// finished sentence, after names and numbers are in: no space between CJK characters, one space between
// Han and Latin letters / digits.
const HAN = "\\u4e00-\\u9fff";
const CJK = HAN + "\\u3000-\\u303f\\uff00-\\uffef\\u2018-\\u201d";
const ZH_GAP = new RegExp(`(?<=[${CJK}])[ \\t]+(?=[${CJK}])`, "g");
const ZH_HAN_LATIN = new RegExp(`(?<=[${HAN}])(?=[A-Za-z0-9+])`, "g");
const ZH_LATIN_HAN = new RegExp(`(?<=[A-Za-z0-9%])(?=[${HAN}])`, "g");
export function zhSpace(s: string): string {
  return s
    .replace(ZH_GAP, "")
    .replace(ZH_HAN_LATIN, " ")
    .replace(ZH_LATIN_HAN, " ");
}
// Copy that follows the frozen spacing and count rules: the teamwork and tactics namespaces and the
// assessment chrome in ui. Older ui text keeps its own separators (e.g. "空格 播放/暂停").
function frozenRules(namespace: string, lookup: string) {
  return (
    namespace === "teamwork" ||
    namespace === "tactics" ||
    lookup.startsWith("assessment_ui.")
  );
}
// Agent name tokens of the assessment copy (⟦Red Sage⟧) become the localized agent name before the
// sentence is finished, as in the TA-3f fixtures.
export function swapNames(value: unknown, names?: Record<string, string>) {
  if (!names || typeof value !== "string") return value;
  return value.replace(/⟦([^⟧]+)⟧/g, (_, token) => names[token] ?? token);
}
export function text(
  lang: Lang,
  key: string,
  vars: Record<string, unknown> = {},
  names?: Record<string, string>,
): string {
  const [namespace, lookup] = key.includes(":") ? key.split(":") : ["ui", key];
  if (names)
    vars = Object.fromEntries(
      Object.entries(vars).map(([k, v]) => [k, swapNames(v, names)]),
    );
  if (frozenRules(namespace, lookup)) {
    let node: any = resources[lang][namespace as "ui"];
    for (const part of lookup.split(".")) node = node?.[part];
    if (typeof node !== "string") throw Error(`Missing text key: ${key}`);
    const tpl = lang === "en" ? countNouns(node, vars) : node;
    const out = template({ k: tpl }, "k", vars);
    return lang === "zh-CN" ? zhSpace(out) : out;
  }
  // Validate strictly before letting i18next resolve the same resource and interpolation.
  template(resources[lang][namespace as "ui"], lookup, vars);
  return i18next.t(lookup, { ns: namespace, lng: lang, ...vars }) as string;
}
export function has(lang: Lang, key: string): boolean {
  try {
    const [ns, lookup] = key.split(":");
    let node: any = resources[lang][ns as "ui"];
    for (const p of lookup.split(".")) node = node?.[p];
    return typeof node === "string";
  } catch {
    return false;
  }
}
export default i18next;
