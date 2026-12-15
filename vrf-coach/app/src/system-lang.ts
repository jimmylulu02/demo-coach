// P6-1d (user decision 2026-12-14): the first run starts in the system language. Chinese (any `zh…` tag) when the
// system's first preferred language is Chinese, English otherwise; a saved choice always wins.
// The webview reports the system language: WebView2 follows the Windows display language, and on macOS WKWebView
// reported `zh-CN` for a `zh-Hans-US` system inside a bundle with the app's Info.plist (checked 2026-12-14).
import type { Lang } from "./i18n";

type NavigatorLike = { languages?: readonly string[]; language?: string };

/** The webview's preferred languages, most preferred first (`navigator.languages`, then `navigator.language`). */
export function webviewLanguages(nav: NavigatorLike | undefined = globalThis.navigator): string[] {
  return [...(nav?.languages ?? []), nav?.language ?? ""];
}

/** The UI language for a system whose preferred languages are `languages` (most preferred first). */
export function systemLang(languages: readonly unknown[] | undefined): Lang {
  const first = (languages ?? []).find((l): l is string => typeof l === "string" && l.trim() !== "");
  return first !== undefined && /^zh(?:[-_]|$)/i.test(first.trim()) ? "zh-CN" : "en";
}

/** The language the app starts in: the saved choice when there is a valid one, else the system language. */
export function startLang(saved: unknown, languages: readonly unknown[] | undefined): Lang {
  return saved === "en" || saved === "zh-CN" ? saved : systemLang(languages);
}
