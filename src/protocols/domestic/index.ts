// Domestic (Chinese) models — DeepSeek / Kimi / GLM / MiniMax — over the
// OpenAI-compatible Chat Completions interface.

import type { PassiveDetector } from "../../core/detector";
import type { Mode } from "../../core/types";
import { ChatClient } from "../chat/client";
import { IntegrityDetector } from "../chat/detectors";
import { normalizeGeminiBaseUrl } from "../gemini";
import type { ProtocolDef } from "../types";
import {
  DOMESTIC_MAX_TOKENS,
  DomesticBasicRequestDetector,
  DomesticJsonOutputDetector,
  DomesticModelConsistencyDetector,
  DomesticToolCallDetector,
  DomesticUsageDetector,
  VendorFingerprintDetector,
  VendorIdentityDetector,
} from "./detectors";
import { VENDORS, vendorById, vendorFromModel, type Vendor } from "./vendors";

const ALL = [
  "basic_request",
  "model_consistency",
  "vendor_identity",
  "vendor_fingerprint",
  "token_usage",
  "function_calling",
  "structured_output",
  "integrity",
];

const MODE_DETECTORS: Record<Mode, ReadonlySet<string>> = {
  quick: new Set(["basic_request", "model_consistency", "vendor_identity", "vendor_fingerprint"]),
  standard: new Set(ALL),
  full: new Set(ALL),
};

export class UnknownVendorError extends Error {
  constructor(model: string) {
    super(`无法从模型名「${model}」判断是哪家厂商，请在「厂商」里手动选择。`);
  }
}

export function resolveVendor(model: string, vendorId?: string): Vendor {
  const v = vendorById(vendorId) ?? vendorFromModel(model);
  if (!v) throw new UnknownVendorError(model);
  return v;
}

function makeClient(vendor: Vendor, baseUrl: string, apiKey: string, timeoutS: number, maxConcurrent: number, passives: PassiveDetector[], signal: AbortSignal) {
  return new ChatClient({
    baseUrl: normalizeGeminiBaseUrl(baseUrl),
    apiKey,
    timeoutS,
    maxConcurrent,
    passives,
    signal,
    broadcastStreams: true,
    sanitize: (body) => {
      // Not every vendor accepts temperature=0 (MiniMax requires > 0); no probe needs it.
      delete body.temperature;
      if (body.max_completion_tokens !== undefined) {
        body.max_tokens = body.max_completion_tokens;
        delete body.max_completion_tokens;
      }
      // GLM: thinking can be switched off per request.
      if (vendor.id === "glm" && body.thinking === undefined) body.thinking = { type: "disabled" };
      // MiniMax: put reasoning in reasoning_details instead of <think> inside content.
      if (vendor.id === "minimax" && body.reasoning_split === undefined) body.reasoning_split = true;
      return body;
    },
  });
}

export const domesticProtocol: ProtocolDef = {
  id: "domestic",
  label: "国产",
  tier: "protocol",
  tierTitle: "协议级 + 厂商指纹",
  tierMessage:
    "国产模型没有服务端签名，无法从密码学上证明真伪。这里检查模型自报身份、响应里有没有别家厂商的字段、model 字段、用量是否合理、工具调用和流式是否正常。能查出换了别家模型和用量造假，不能可靠区分同一家的不同型号（例如 flash 冒充 pro）。",
  modelChoices: VENDORS.flatMap((v) => v.models),
  preferredDefaults: VENDORS.flatMap((v) => v.models),
  placeholderBaseUrl: "https://api.deepseek.com",
  supportsLongContext: false,
  display: [
    ["basic_request", "基础请求"],
    ["model_consistency", "型号一致性"],
    ["vendor_identity", "身份自报"],
    ["vendor_fingerprint", "厂商指纹"],
    ["token_usage", "用量合理性"],
    ["function_calling", "工具调用"],
    ["structured_output", "结构化输出"],
    ["integrity", "流式完整性"],
  ],
  modeDetectors: MODE_DETECTORS,
  normalizeBaseUrl: normalizeGeminiBaseUrl,

  buildSpec(baseUrl, apiKey, config, extra) {
    const vendor = resolveVendor(extra?.officialModel ?? extra?.model ?? "", extra?.vendor);
    const integrity = new IntegrityDetector("gemini", { maxTokens: DOMESTIC_MAX_TOKENS, displayName: "流式完整性" });
    return {
      detectors: [
        new DomesticBasicRequestDetector(),
        new DomesticModelConsistencyDetector(vendor, extra?.officialModel),
        new VendorIdentityDetector(vendor),
        new VendorFingerprintDetector(vendor),
        new DomesticUsageDetector(),
        new DomesticToolCallDetector(),
        new DomesticJsonOutputDetector(),
        integrity,
      ],
      modeDetectors: MODE_DETECTORS,
      makeClient: (passives, signal) => {
        const client = makeClient(vendor, baseUrl, apiKey, config.requestTimeoutS, config.maxConcurrent, passives, signal);
        return { client, throttle: client.throttle };
      },
    };
  },

  async preflight(baseUrl, apiKey, model, signal, extra) {
    const vendor = resolveVendor(model, extra?.vendor);
    const client = makeClient(vendor, baseUrl, apiKey, 30, 1, [], signal ?? new AbortController().signal);
    await client.rawCreate({ model, max_completion_tokens: 64, messages: [{ role: "user", content: "ok" }] });
  },
};
