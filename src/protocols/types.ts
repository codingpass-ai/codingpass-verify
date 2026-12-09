import type { ProtocolRunnerSpec } from "../core/runner";
import type { DetectionTier, ExecutionConfig, Mode, Protocol } from "../core/types";

/** Per-run inputs some protocols need (domestic: which vendor's model this is). */
export interface SpecExtra {
  model?: string;
  vendor?: string;
  /** Domestic: official model name when the relay uses its own name for it. */
  officialModel?: string;
}

export interface ProtocolDef {
  id: Protocol;
  label: string;
  tier: DetectionTier;
  tierTitle: string;
  tierMessage: string;
  /** Suggested model names for the form. */
  modelChoices: string[];
  /** Order used to pick a default from a relay's /models list. */
  preferredDefaults: string[];
  placeholderBaseUrl: string;
  supportsLongContext: boolean;
  /** Detector names in report order, with display labels. */
  display: Array<[string, string]>;
  modeDetectors: Record<Mode, ReadonlySet<string>>;
  normalizeBaseUrl(baseUrl: string): string;
  buildSpec(baseUrl: string, apiKey: string, config: ExecutionConfig, extra?: SpecExtra): ProtocolRunnerSpec<any>;
  /** One tiny request; throws when the relay rejects the model. */
  preflight(baseUrl: string, apiKey: string, model: string, signal?: AbortSignal, extra?: SpecExtra): Promise<void>;
}

export function pickDefaultModel(preferred: string[], available: string[]): string | null {
  if (!available.length) return null;
  for (const pref of preferred) {
    for (const m of available) {
      const bare = m.replace(/^models\//, "");
      if (bare === pref || bare.startsWith(pref + "-")) return m;
    }
  }
  return available[0];
}

/** Stable sort: preferred aliases first (by preference index), others keep order. */
export function sortByPreference(preferred: string[], available: string[]): string[] {
  const rank = (m: string) => {
    const bare = m.replace(/^models\//, "");
    const i = preferred.findIndex((p) => bare === p || bare.startsWith(p + "-"));
    return i === -1 ? preferred.length : i;
  };
  return available.map((m, i) => ({ m, i, r: rank(m) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.m);
}
