// Claude model table and mode mapping. Ported from Veridrop
// protocols/anthropic/config.py (AGPL-3.0).

import type { Mode } from "../../core/types";
import { sameModelAllowingSnapshot } from "../../core/util";

export const DETECTOR_WEIGHTS: Record<string, number> = {
  identity: 5,
  behavioral_signature: 15,
  thinking_signature: 25,
  consistency: 10,
  knowledge: 10,
  pdf: 8,
  structured_output: 12,
  protocol: 5,
  integrity: 5,
  token_usage: 10,
  message_id: 5,
  long_context: 15,
};

export const MODE_DETECTORS: Record<Mode, ReadonlySet<string>> = {
  quick: new Set(["identity", "thinking_signature", "consistency", "protocol", "message_id"]),
  standard: new Set([
    "identity",
    "thinking_signature",
    "consistency",
    "knowledge",
    "structured_output",
    "protocol",
    "integrity",
    "token_usage",
    "message_id",
  ]),
  full: new Set(Object.keys(DETECTOR_WEIGHTS)),
};

export interface ModelInfo {
  alias: string;
  contextTokens: number;
  /** thinking: {type: "enabled", budget_tokens} */
  supportsExtendedThinking: boolean;
  /** thinking: {type: "adaptive"} + output_config.effort */
  supportsAdaptiveThinking: boolean;
  /** Opus 4.7 tokenizer and later (~1–1.35x tokens for the same text). */
  newTokenizer: boolean;
  /** false → `temperature` (any non-default value) returns HTTP 400. */
  acceptsTemperature: boolean;
  /** false → tool_choice {type: "any" | "tool"} returns HTTP 400; use "auto". */
  forcedToolChoice: boolean;
  /**
   * How ordinary (non-thinking) probes keep the model from thinking:
   * - "none": thinks only when asked (no change needed)
   * - "disabled" / "between_tools": send that thinking type
   * - "always": thinking can't be turned off; send effort=low and leave
   *   max_tokens headroom, and don't judge output-token counts.
   */
  quietThinking: "none" | "disabled" | "between_tools" | "always";
  /** Effort for the thinking-signature probe. */
  probeEffort: "high" | "xhigh";
}

type Flags = Partial<Omit<ModelInfo, "alias" | "contextTokens">>;

const legacy = (alias: string, contextTokens: number, f: Flags = {}): ModelInfo => ({
  alias,
  contextTokens,
  supportsExtendedThinking: true,
  supportsAdaptiveThinking: false,
  newTokenizer: false,
  acceptsTemperature: true,
  forcedToolChoice: true,
  quietThinking: "none",
  probeEffort: "high",
  ...f,
});

// Current generation: adaptive thinking only, no sampling params, new tokenizer, 1M context.
const gen5 = (alias: string, f: Flags = {}): ModelInfo =>
  legacy(alias, 1_000_000, {
    supportsExtendedThinking: false,
    supportsAdaptiveThinking: true,
    newTokenizer: true,
    acceptsTemperature: false,
    ...f,
  });

/** Ordered newest first; lookup tries longer aliases first anyway. */
export const MODELS: ModelInfo[] = [
  gen5("claude-fable-5-2", { forcedToolChoice: false, quietThinking: "always" }),
  gen5("claude-fable-5-1", { forcedToolChoice: false, quietThinking: "always" }),
  gen5("claude-fable-5", { quietThinking: "always" }),
  gen5("claude-mythos-5-2", { forcedToolChoice: false, quietThinking: "always" }),
  gen5("claude-mythos-5-1", { forcedToolChoice: false, quietThinking: "always" }),
  gen5("claude-mythos-5", { quietThinking: "always" }),
  gen5("claude-opus-5-5", { forcedToolChoice: false, quietThinking: "always" }),
  gen5("claude-opus-5", { quietThinking: "disabled" }),
  gen5("claude-sonnet-5-5", { forcedToolChoice: false, quietThinking: "between_tools" }),
  gen5("claude-sonnet-5", { quietThinking: "disabled" }),
  gen5("claude-haiku-5-5", { quietThinking: "disabled" }),
  // Opus 4.7 / 4.8: adaptive only, thinking off unless requested.
  gen5("claude-opus-4-8", { probeEffort: "xhigh" }),
  gen5("claude-opus-4-7", { probeEffort: "xhigh" }),
  legacy("claude-sonnet-4-6", 1_000_000, { supportsAdaptiveThinking: true }),
  legacy("claude-opus-4-6", 1_000_000),
  legacy("claude-haiku-4-5", 200_000),
  legacy("claude-sonnet-4-5", 200_000),
  legacy("claude-opus-4-5", 200_000),
  legacy("claude-opus-4-1", 200_000),
];

const canon = (s: string) => s.trim().toLowerCase().replace(/[._]/g, "-");
const BY_LENGTH = [...MODELS].sort((a, b) => b.alias.length - a.alias.length);

/**
 * Find the model family in a relay-supplied name. Tolerates snapshots
 * (`claude-haiku-4-5-20251001`), dotted versions (`claude-sonnet-4.5`),
 * vendor prefixes (`anthropic/claude-opus-5-5`) and suffixes (`-thinking`),
 * but never maps `claude-opus-5-5` to `claude-opus-5`.
 */
export function lookupModel(model: string): ModelInfo | null {
  const id = canon(model);
  for (const info of BY_LENGTH) {
    const a = canon(info.alias);
    const i = id.indexOf(a);
    if (i === -1) continue;
    const before = i === 0 ? "" : id[i - 1];
    const after = id.slice(i + a.length);
    if ((before === "" || before === "/" || before === ":") && (after === "" || after.startsWith("-") || after.startsWith("@"))) {
      // `claude-opus-5` must not swallow `claude-opus-5-5`: a numeric segment right after is a different version.
      if (/^-\d(?:-|$)/.test(after) && !/^-\d{8}/.test(after)) continue;
      return info;
    }
  }
  return null;
}

/** Same model, allowing only a snapshot / date suffix on either side. */
export function claudeModelsMatch(req: string, resp: string): boolean {
  return sameModelAllowingSnapshot(canon(req), canon(resp));
}
