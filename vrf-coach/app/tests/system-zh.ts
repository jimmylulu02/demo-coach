// Tests that render the app's model without saved settings (static renders, no effects) start in Chinese, as they did
// before P6-1d: the first-run language now follows the system (src/system-lang.ts) and Node reports its own locale,
// so these tests pin a Chinese system. Import this module before src/state.
Object.defineProperties(globalThis.navigator, {
  language: { configurable: true, get: () => "zh-CN" },
  languages: { configurable: true, get: () => ["zh-CN"] },
});
