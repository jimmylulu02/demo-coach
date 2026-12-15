import type { Lang } from "./i18n";
export const metricKey = (id: string) =>
  id
    .replace(/\.(rifle|sidearm|smg|sniper_rifle|machine_gun|shotgun)$/, "")
    .replaceAll(".", "_");
export function fmtNum(id: string, value: number) {
  const key = metricKey(id);
  return key.endsWith("_ms")
    ? value.toFixed(0)
    : /crosshair_angle|crosshair_pitch|_dist_m$|_pct/.test(key)
      ? value.toFixed(1)
      : String(Number(value.toFixed(2)));
}
export function fmtUnit(id: string, value: number, lang: Lang) {
  const key = metricKey(id);
  const number = fmtNum(id, value);
  return (
    number +
    (key.endsWith("_ms")
      ? lang === "en"
        ? " ms"
        : " 毫秒"
      : /crosshair_angle|crosshair_pitch/.test(key)
        ? "°"
        : key.endsWith("_dist_m")
          ? lang === "en"
            ? " m"
            : " 米"
          : key.includes("_pct")
            ? "%"
            : "")
  );
}
export function evidenceClock(time: number, buy: number) {
  if (time < buy) return null;
  const secs = Math.max(0, Math.ceil(100 - (time - buy) / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}
export function metricMax(id: string, value: number, peer: number) {
  const m = Math.max(value, peer) * 1.25;
  const pct = metricKey(id).includes("_pct");
  const step = pct ? 10 : m > 200 ? 100 : m > 20 ? 10 : m > 5 ? 2 : 1;
  return Math.max(
    1,
    Math.min(pct ? 100 : Infinity, Math.ceil(m / step) * step),
  );
}
export function gapCount(s: number) {
  const a = Math.abs(s);
  return a < 0.25 ? 1 : a < 0.5 ? 2 : a < 1 ? 3 : a < 1.5 ? 4 : 5;
}
export function confidence(n: number, min: number) {
  const q = n / (n + min);
  return q >= 0.85 ? "high" : q >= 0.67 ? "medium" : "low";
}
export function date(value: string, lang: Lang, time = false) {
  return new Intl.DateTimeFormat(lang === "en" ? "en-US" : "zh-CN", {
    month: "short",
    day: "numeric",
    ...(time ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}),
  }).format(new Date(value));
}

/** Map display names, en and zh: pipeline/ref/maps.csv (`name_en`, `name_zh`). A test checks the two agree. Saved AI
 *  reports store the map names in the report's language; the app's own chrome (saved list, report header, confirm
 *  dialog) shows them in the UI language through `mapName` (P5-3). The report body keeps the report's language. */
export const MAP_NAMES: readonly (readonly [en: string, zh: string])[] = [
  ["Gauntlet", "异变轮战"],
  ["Ascent", "亚海悬城"],
  ["Split", "霓虹町"],
  ["Fracture", "裂变峡谷"],
  ["Bind", "源工重镇"],
  ["Skirmish A", "斗牛 1"],
  ["Skirmish B", "斗牛 2"],
  ["Skirmish C", "斗牛 3"],
  ["Skirmish E", "斗牛 5"],
  ["Skirmish D", "斗牛 4"],
  ["Breeze", "微风岛屿"],
  ["District", "商街"],
  ["Kasbah", "古城"],
  ["Drift", "渔市"],
  ["Glitch", "乱次元"],
  ["Piazza", "小镇"],
  ["Abyss", "幽邃地窟"],
  ["Lotus", "莲华古城"],
  ["Sunset", "日落之城"],
  ["Basic Training", "基础训练"],
  ["Pearl", "深海明珠"],
  ["Summit", "天枢云阙"],
  ["Icebox", "森寒冬港"],
  ["The Range", "靶场"],
  ["Corrode", "盐海矿镇"],
  ["Haven", "隐世修所"],
];
const MAP_BY_NAME = new Map(MAP_NAMES.flatMap(([en, zh]) => [[en, { en, zh }], [zh, { en, zh }]] as const));
/** A map's display name in `lang`, given its name in either language; an unknown name is shown as written. */
export function mapName(name: string, lang: Lang): string {
  const pair = MAP_BY_NAME.get(name);
  return pair ? pair[lang === "en" ? "en" : "zh"] : name;
}
/** Saved-report map names joined for the app's chrome, in the UI language. */
export const mapList = (names: string[], lang: Lang) =>
  names.map((name) => mapName(name, lang)).join(lang === "en" ? ", " : "、");
