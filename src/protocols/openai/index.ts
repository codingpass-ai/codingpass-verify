// OpenAI Chat Completions protocol. Ported from Veridrop protocols/openai (AGPL-3.0).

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
import { ChatLongContextDetector } from "../chat/longContext";
import { OpenAIProtocolDetector } from "../chat/passive";
import type { ProtocolDef } from "../types";

const ALL = ["basic_request", "model_consistency", "function_calling", "structured_output", "protocol", "integrity", "token_billing", "long_context"];

const MODE_DETECTORS: Record<Mode, ReadonlySet<string>> = {
  quick: new Set(["basic_request", "model_consistency", "protocol"]),
  standard: new Set(ALL.filter((n) => n !== "long_context")),
  // full includes long_context, which self-skips unless opted in.
  full: new Set(ALL),
};

const canon = (s: string) => s.replace(/[._]/g, "-");

/** Same model up to a snapshot suffix (dot / underscore ≡ hyphen); `gpt-5.4` ≠ `gpt-5.4-mini`. */
export function openaiModelsMatch(req: string, resp: string): boolean {
  return sameModelAllowingSnapshot(canon(req).toLowerCase(), canon(resp).toLowerCase());
}

// Reasoning families that reject `temperature` (even 0). Their -mini / -nano
// variants are different models that accept it and must keep it. Models not
// listed here are still covered: the client drops `temperature` after a 400
// that names it.
const TEMPERATURE_REJECTING = ["gpt-6", "gpt-5.6", "gpt-5.5", "gpt-5.4"];

export function rejectsTemperature(model: string): boolean {
  const m = canon(model);
  for (const fam of TEMPERATURE_REJECTING) {
    const f = canon(fam);
    if (!m.startsWith(f)) continue;
    const tail = m.slice(f.length);
    return !(tail.startsWith("-mini") || tail.startsWith("-nano"));
  }
  return false;
}

export function normalizeOpenAIBaseUrl(u: string): string {
  const s = u.trim().replace(/\/+$/, "");
  return s.endsWith("/v1") ? s : `${s}/v1`;
}

function makeClient(baseUrl: string, apiKey: string, timeoutS: number, maxConcurrent: number, passives: ChatClient["throttle"]["opts"]["passives"], signal: AbortSignal) {
  return new ChatClient({
    baseUrl: normalizeOpenAIBaseUrl(baseUrl),
    apiKey,
    timeoutS,
    maxConcurrent,
    passives,
    signal,
    broadcastStreams: false,
    sanitize: (body) => {
      if (typeof body.model === "string" && rejectsTemperature(body.model)) delete body.temperature;
      return body;
    },
  });
}

export const openaiProtocol: ProtocolDef = {
  id: "openai",
  label: "OpenAI",
  tier: "behavioral",
  tierTitle: "行为 / 协议级验证",
  tierMessage:
    "OpenAI 没有服务端签名，无法从密码学上证明真伪。这里检测接口是否符合 Chat Completions 规范、能力是否完整、usage 里有没有其他厂商后端的残留字段。",
  modelChoices: [
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6-astra",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.3-codex",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
  ],
  preferredDefaults: [
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5-mini",
    "gpt-4o-mini",
  ],
  placeholderBaseUrl: "https://api.example.com/v1",
  supportsLongContext: true,
  display: [
    ["basic_request", "基础请求"],
    ["model_consistency", "模型一致性"],
    ["function_calling", "函数调用"],
    ["structured_output", "结构化输出"],
    ["protocol", "协议规范性"],
    ["integrity", "流式一致性"],
    ["token_billing", "Token 计费"],
    ["long_context", "长上下文真实性"],
  ],
  modeDetectors: MODE_DETECTORS,
  normalizeBaseUrl: normalizeOpenAIBaseUrl,

  buildSpec(baseUrl, apiKey, config) {
    return {
      detectors: [
        new BasicRequestDetector("openai"),
        new ModelConsistencyDetector("openai", openaiModelsMatch),
        new FunctionCallingDetector(),
        new StructuredOutputDetector("openai"),
        new OpenAIProtocolDetector(),
        new IntegrityDetector("openai"),
        new TokenUsageDetector("openai"),
        new ChatLongContextDetector(),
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
          messages: [{ role: "user", content: "Reply with: ok" }],
          stream_options: { include_usage: true },
        });
      },
    };
  },

  async preflight(baseUrl, apiKey, model, signal) {
    const client = makeClient(baseUrl, apiKey, 15, 1, [], signal ?? new AbortController().signal);
    await client.rawCreate({ model, max_completion_tokens: 16, messages: [{ role: "user", content: "ok" }] });
  },
};
