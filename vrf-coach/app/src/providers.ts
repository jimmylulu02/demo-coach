import providerSettings from "../../llm/providers.json";
import type { CoachProvider as Provider } from "./types";

/** One source for the providers the player can pick (AI2-9): llm/providers.json, which the native side also reads
 *  for prices and request settings. Its key order is the picker order (tested ones first), `tested` drives the
 *  "Tested" / "Untested" tag (the provider's default `model` was run through the AI coach eval) and
 *  `default_provider` is what a fresh install uses and the picker marks as recommended. */
export const PROVIDERS: { id: Provider; model: string; tested: boolean }[] =
  Object.entries(providerSettings.providers).map(([id, p]) => ({
    id: id as Provider,
    model: p.model,
    tested: p.tested,
  }));
export const DEFAULT_PROVIDER = providerSettings.default_provider as Provider;
export const defaultModels = Object.fromEntries(
  PROVIDERS.map((p) => [p.id, p.model]),
) as Record<Provider, string>;
/** The i18n keys of a provider's name, its tag and the tag's one-line explanation. */
export function providerKeys(provider: Provider) {
  const tested = PROVIDERS.find((p) => p.id === provider)?.tested ?? false;
  return {
    name: `scaffold.provider_${provider === "anthropic" ? "claude" : provider}`,
    tested,
    tag: tested ? "llm.provider_tested" : "llm.provider_untested",
    help: tested ? "llm.provider_tested_help" : "llm.provider_untested_help",
  };
}
