import { invoke } from "@tauri-apps/api/core";
import { native } from "./backend";
import type { Lang } from "./i18n";
import type { CoachConfig, CoachDetail, CoachProvider } from "./types";
import { DEFAULT_PROVIDER, defaultModels } from "./providers";
export type Provider = CoachProvider;
export { DEFAULT_PROVIDER, PROVIDERS, defaultModels, providerKeys } from "./providers";
export type AiSettings = {
  provider: Provider;
  model: string;
  keep_reports?: boolean;
  /** TD-A: the AI report's default detail level ("detailed" when unset). */
  detail?: CoachDetail;
};
export interface ConnectionPreview {
  id: number;
  hash: string;
  revision: number;
  body: string;
  endpoint: string;
  bytes: number;
  input_tokens_estimate: number;
  max_output_tokens: number;
  estimated_usd: number | null;
  price_checked_on: string;
}
export function configOf(
  ai: AiSettings | undefined,
  language: Lang,
): CoachConfig {
  return {
    provider: ai?.provider ?? DEFAULT_PROVIDER,
    model: ai?.model ?? defaultModels[ai?.provider ?? DEFAULT_PROVIDER],
    language,
  };
}
export function errorKey(error: unknown): string {
  const value = String(error);
  return /^llm_error\.(missing_key|auth|quota|rate_limit|model_config|network|cancelled|refused|invalid_output(\|[\w./-]{1,80})?|input_limit|privacy|keychain|consent|offline|export|coach_duplicate_agent|coach_unsupported_map|coach_data|coach_selection|updating)$/.test(
    value,
  )
    ? value
    : "llm_error.network";
}
export function errorText(
  t: (key: string, vars?: Record<string, string>) => string,
  key: string,
): string {
  const [base, rule] = key.split("|");
  return rule ? t("llm_error.invalid_output_rule", { rule }) : t(base);
}
export const invalidateConnection = () =>
  native ? invoke<void>("llm_invalidate") : Promise.resolve();
export const cancelConnection = (id: number) =>
  native ? invoke<void>("llm_cancel", { id }) : Promise.resolve();
export async function keyAction(
  provider: Provider,
  action: "save" | "delete" | "status",
  key?: string,
  memoryOnly?: boolean,
): Promise<boolean> {
  if (!native) {
    if (action === "status") return false;
    throw Error("llm_error.offline");
  }
  return invoke("llm_key", {
    provider,
    action,
    key: key ?? null,
    memoryOnly: memoryOnly ?? false,
  });
}
export async function previewConnection(
  config: CoachConfig,
): Promise<ConnectionPreview> {
  if (!native) throw Error("llm_error.offline");
  return invoke("llm_connection_preview", { config });
}

export async function sendConnection(
  preview: ConnectionPreview,
  config: CoachConfig,
) {
  if (!native) throw Error("llm_error.offline");
  return invoke<void>("llm_connection_send", {
    id: preview.id,
    hash: preview.hash,
    revision: preview.revision,
    config,
  });
}
