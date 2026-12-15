import { createContext, useContext, useState } from "react";
import {
  agentImage,
  agentLetters,
  riotAssets,
  type RiotAssetManifest,
} from "./riot-assets";

export const ExportPortraits = createContext<
  Record<string, string> | undefined
>(undefined);

export type AgentSize = 16 | 20 | 24 | 32 | 40;
export function AgentIcon({
  name,
  zh,
  lang,
  team,
  size,
  manifest = riotAssets,
}: {
  name: string;
  zh: string;
  lang: string;
  team?: "ally" | "enemy";
  size: AgentSize;
  manifest?: RiotAssetManifest;
}) {
  const embedded = useContext(ExportPortraits);
  const source = embedded ? embedded[name] : agentImage(name, manifest);
  const [failed, setFailed] = useState<string>();
  const image = source && source !== failed;
  return (
    <span
      className={`agent-icon ${team ?? "neutral"} ${image ? "" : "fallback"}`}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderWidth: size === 16 ? 1.5 : 2,
        fontSize: size * 0.45,
      }}
    >
      {image ? (
        <img src={source} alt="" onError={() => setFailed(source)} />
      ) : (
        agentLetters(name, zh, lang)
      )}
    </span>
  );
}
