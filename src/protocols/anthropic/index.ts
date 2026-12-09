// Claude (Anthropic Messages API) protocol. Ported from Veridrop protocols/anthropic (AGPL-3.0).

import type { PassiveDetector } from "../../core/detector";
import type { ProtocolDef } from "../types";
import { AnthropicClient, normalizeAnthropicBaseUrl } from "./client";
import { MODE_DETECTORS } from "./config";
import {
  BehavioralSignatureDetector,
  ClaudeIntegrityDetector,
  ClaudeProtocolDetector,
  ClaudeStructuredOutputDetector,
  ClaudeTokenUsageDetector,
  ConsistencyDetector,
  IdentityDetector,
  KnowledgeDetector,
  MessageIdDetector,
  PdfDetector,
  ThinkingSignatureDetector,
} from "./detectors";
import { ClaudeLongContextDetector } from "./longContext";

function makeClient(baseUrl: string, apiKey: string, timeoutS: number, maxConcurrent: number, passives: PassiveDetector[], signal: AbortSignal) {
  return new AnthropicClient({ baseUrl, apiKey, timeoutS, maxConcurrent, passives, signal });
}

export const anthropicProtocol: ProtocolDef = {
  id: "anthropic",
  label: "Claude",
  tier: "cryptographic",
  tierTitle: "签名级验证",
  tierMessage:
    "Claude 开启 thinking 时，响应里的 signature 由 Anthropic 服务端生成，换成别家模型的中转站给不出来。这一项通过时是最强的真伪信号。",
  modelChoices: [
    "claude-opus-5-5",
    "claude-fable-5-2",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5-20251001",
  ],
  preferredDefaults: [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-sonnet-4-6",
    "claude-opus-4-6",
    "claude-haiku-4-5",
  ],
  placeholderBaseUrl: "https://api.example.com",
  supportsLongContext: true,
  display: [
    ["identity", "身份一致性"],
    ["behavioral_signature", "行为签名验证"],
    ["thinking_signature", "思维签名验证"],
    ["consistency", "模型一致性"],
    ["knowledge", "知识准确度"],
    ["pdf", "PDF 文档识别"],
    ["structured_output", "结构化输出"],
    ["protocol", "协议规范性"],
    ["integrity", "响应完整性"],
    ["token_usage", "Token 用量"],
    ["message_id", "消息标识规范"],
    ["long_context", "长上下文真实性"],
  ],
  modeDetectors: MODE_DETECTORS,
  normalizeBaseUrl: normalizeAnthropicBaseUrl,

  buildSpec(baseUrl, apiKey, config) {
    return {
      detectors: [
        new IdentityDetector(),
        new BehavioralSignatureDetector(),
        new ThinkingSignatureDetector(),
        new ConsistencyDetector(),
        new KnowledgeDetector(),
        new PdfDetector(),
        new ClaudeStructuredOutputDetector(),
        new ClaudeProtocolDetector(),
        new ClaudeIntegrityDetector(),
        new ClaudeTokenUsageDetector(),
        new MessageIdDetector(),
        new ClaudeLongContextDetector(),
      ],
      modeDetectors: MODE_DETECTORS,
      makeClient: (passives, signal) => {
        const client = makeClient(baseUrl, apiKey, config.requestTimeoutS, config.maxConcurrent, passives, signal);
        return { client, throttle: client.throttle };
      },
      ttftProbe: async (client: AnthropicClient, model: string) => {
        for await (const _ of client.messagesStream({ model, max_tokens: 5, messages: [{ role: "user", content: "ok" }] })) {
          // drain
        }
      },
    };
  },

  async preflight(baseUrl, apiKey, model, signal) {
    const client = makeClient(baseUrl, apiKey, 15, 1, [], signal ?? new AbortController().signal);
    await client.rawCreate({ model, max_tokens: 4, messages: [{ role: "user", content: "ok" }] });
  },
};
