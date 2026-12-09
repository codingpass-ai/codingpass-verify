// Gemini via its OpenAI-compatible Chat Completions endpoint.
// Ported from Veridrop protocols/gemini (AGPL-3.0). No native
// generateContent path: nearly every relay exposes Gemini as /v1/chat/completions.

import type { Mode } from "../../core/types";
import { sameModelAllowingSnapshot } from "../../core/util";
import { ChatClient, collectStream } from "../chat/client";
import {
  BasicRequestDetector,
  FunctionCallingDetector,
  IntegrityDetector,
  ModelConsistencyDetector,
  StructuredOutputDetector,
  TokenUsageDetector,
} from "../chat/detectors";
import { GeminiProtocolDetector } from "../chat/passive";
import type { ProtocolDef } from "../types";

const ALL = ["basic_request", "model_info", "function_calling", "structured_output", "protocol", "integrity", "token_usage"];

const MODE_DETECTORS: Record<Mode, ReadonlySet<string>> = {
  quick: new Set(["basic_request", "model_info", "protocol"]),
  standard: new Set(ALL),
  full: new Set(ALL),
};

const canon = (s: string) => s.replace(/^models\//, "").replace(/[._]/g, "-");

/** Bare alias, dated snapshot (`-001`, `-09-2025`) or `models/` prefix match; `-lite` / `-preview` variants do not. */
export function geminiModelsMatch(req: string, resp: string): boolean {
  return sameModelAllowingSnapshot(canon(req).toLowerCase(), canon(resp).toLowerCase());
}

/** Keep explicit prefixes (/v1, /v1beta/openai); a bare host root gets /v1. */
export function normalizeGeminiBaseUrl(u: string): string {
  const s = u.trim().replace(/\/+$/, "");
  try {
    const url = new URL(s);
    if (url.pathname === "" || url.pathname === "/") return `${url.protocol}//${url.host}/v1`;
  } catch {
    // fall through: invalid URLs are rejected by the form
  }
  return s;
}

function makeClient(baseUrl: string, apiKey: string, timeoutS: number, maxConcurrent: number, passives: ChatClient["throttle"]["opts"]["passives"], signal: AbortSignal) {
  return new ChatClient({
    baseUrl: normalizeGeminiBaseUrl(baseUrl),
    apiKey,
    timeoutS,
    maxConcurrent,
    passives,
    signal,
    broadcastStreams: true,
  });
}

export const geminiProtocol: ProtocolDef = {
  id: "gemini",
  label: "Gemini",
  tier: "protocol",
  tierTitle: "协议级验证",
  tierMessage:
    "通过 OpenAI 兼容协议 (POST /chat/completions) 探测 Gemini 中转站，检查响应字段、tool 调用、结构化输出、流式一致性和 usage 是否符合规范。不提供密码学级的真伪证明。",
  modelChoices: [
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-3.1-pro-preview",
    "gemini-3.1-flash-lite-preview",
    "gemini-3-pro-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
  ],
  preferredDefaults: [
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-3.1-pro-preview",
    "gemini-3-pro-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
  ],
  placeholderBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  supportsLongContext: false,
  display: [
    ["basic_request", "基础请求"],
    ["model_info", "模型响应形状"],
    ["function_calling", "函数调用"],
    ["structured_output", "结构化输出"],
    ["protocol", "协议规范性"],
    ["integrity", "流式一致性"],
    ["token_usage", "Token 用量"],
  ],
  modeDetectors: MODE_DETECTORS,
  normalizeBaseUrl: normalizeGeminiBaseUrl,

  buildSpec(baseUrl, apiKey, config) {
    return {
      detectors: [
        new BasicRequestDetector("gemini"),
        new ModelConsistencyDetector("gemini", geminiModelsMatch),
        new FunctionCallingDetector(),
        new StructuredOutputDetector("gemini"),
        new GeminiProtocolDetector(),
        new IntegrityDetector("gemini"),
        new TokenUsageDetector("gemini"),
      ],
      modeDetectors: MODE_DETECTORS,
      makeClient: (passives, signal) => {
        const client = makeClient(baseUrl, apiKey, config.requestTimeoutS, config.maxConcurrent, passives, signal);
        return { client, throttle: client.throttle };
      },
      ttftProbe: async (client: ChatClient, model: string) => {
        await collectStream(client, {
          model,
          max_completion_tokens: 8,
          temperature: 0,
          messages: [{ role: "user", content: "Reply with: ok" }],
        });
      },
    };
  },

  async preflight(baseUrl, apiKey, model, signal) {
    const client = makeClient(baseUrl, apiKey, 15, 1, [], signal ?? new AbortController().signal);
    await client.rawCreate({ model, max_completion_tokens: 16, messages: [{ role: "user", content: "ok" }] });
  },
};
