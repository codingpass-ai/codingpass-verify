import type { Protocol } from "../core/types";
import { anthropicProtocol } from "./anthropic";
import { domesticProtocol } from "./domestic";
import { vendorFromModel } from "./domestic/vendors";
import { geminiProtocol } from "./gemini";
import { openaiProtocol } from "./openai";
import type { ProtocolDef } from "./types";

export const PROTOCOLS: Record<Protocol, ProtocolDef> = {
  anthropic: anthropicProtocol,
  openai: openaiProtocol,
  gemini: geminiProtocol,
  domestic: domesticProtocol,
};

/** Infer the protocol from a model name; null when it is not recognisable. */
export function protocolFromModel(model: string): Protocol | null {
  const s = model.trim().toLowerCase().replace(/^models\//, "");
  if (s.startsWith("gemini-")) return "gemini";
  if (/^(gpt-|o1|o3|o4|chatgpt)/.test(s)) return "openai";
  if (s.startsWith("claude")) return "anthropic";
  if (vendorFromModel(s)) return "domestic";
  return null;
}
