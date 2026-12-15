export interface RiotAssetManifest {
  enabled: boolean;
  agents: Record<string, string>;
  maps: Record<string, string>;
}
declare const __DC_RIOT_ASSETS__: RiotAssetManifest;
// Vite injects the staged manifest; tests and previews without assets use discs.
export const riotAssets: RiotAssetManifest =
  typeof __DC_RIOT_ASSETS__ === "undefined"
    ? { enabled: false, agents: {}, maps: {} }
    : __DC_RIOT_ASSETS__;

export function agentImage(
  name: string,
  manifest = riotAssets,
): string | undefined {
  const file =
    manifest.enabled && Object.hasOwn(manifest.agents, name)
      ? manifest.agents[name]
      : undefined;
  return file ? `${import.meta.env?.BASE_URL ?? "./"}${file}` : undefined;
}

export function agentLetters(name: string, zh: string, lang: string): string {
  return lang === "zh-CN" ? Array.from(zh || name)[0] : name.slice(0, 2);
}
