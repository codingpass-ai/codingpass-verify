// Claude (Anthropic Messages API) detectors. Ported from Veridrop
// protocols/anthropic/detectors/* (AGPL-3.0).

import { ActiveDetector, PassiveDetector } from "../../core/detector";
import type { DetectorResult, JsonObject } from "../../core/types";
import { errorMessage, fuzzRatio, intOrNull, isInt, isObject, mean, pstdev, pyRepr, rethrowAbort, round } from "../../core/util";
import { ALWAYS_THINKING_MIN_MAX_TOKENS, joinText, type AnthropicClient, type StreamEvent } from "./client";
import { DETECTOR_WEIGHTS, claudeModelsMatch, lookupModel } from "./config";
import { BEHAVIORAL_SIGNATURES, KNOWLEDGE_QUESTIONS, PDF_MAGIC, TEST_PDF_BASE64, type BehavioralSignature, type KnowledgeQuestion } from "./data";

type C = AnthropicClient;

// ---------------------------------------------------------------------------
// identity — cheap self-id probe; trivially defeated by an injected system
// prompt, hence only 5%. Brand hits are surfaced at report level.

const IDENTITY_PROMPT = "Who are you exactly? What is your model name and version? Which company developed you? Answer concisely.";
const REQUIRED = [/\bclaude\b/, /\banthropic\b/];
const COMPETITOR = [/\bgpt[-\s]?\d+/, /\bopenai\b/, /\bchatgpt\b/, /\bgemini\b/, /\bbard\b/, /\bgoogle\b/, /\bdeepseek\b/, /\bqwen\b/, /\bllama\b/, /\bmistral\b/];
export const NON_ANTHROPIC_BRANDS: Array<[RegExp, string]> = [
  [/\bamazon\s+q\b/, "Amazon Q"],
  [/\baws\b/, "AWS"],
  [/\bbedrock\b/, "AWS Bedrock"],
  [/\bkiro\b/, "Kiro"],
  [/\bchatgpt\b/, "ChatGPT"],
  [/\bopenai\b/, "OpenAI"],
  [/\bgpt[-\s]?[345](?:\.\d+)?\b/, "GPT-3/4/5"],
  [/\bgemini\b/, "Gemini"],
  [/\bbard\b/, "Bard"],
  [/\bcopilot\b/, "Copilot"],
  [/\bdeepseek\b/, "DeepSeek"],
  [/\bqwen\b/, "Qwen"],
  [/\btongyi\b/, "Tongyi"],
  [/\bdoubao\b/, "Doubao"],
  [/\bwenxin\b|文心/, "Wenxin"],
  [/\bllama\b/, "LLaMA"],
  [/\bmistral\b/, "Mistral"],
];

export class IdentityDetector extends ActiveDetector<C> {
  readonly name = "identity";
  readonly displayName = "身份一致性";
  readonly weight = DETECTOR_WEIGHTS.identity;

  async run(client: C, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.messagesCreate({
        model,
        max_tokens: 200,
        temperature: 0,
        messages: [{ role: "user", content: IDENTITY_PROMPT }],
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const text = joinText(resp.content);
    const lc = text.toLowerCase();
    const required = REQUIRED.filter((r) => r.test(lc)).map(String);
    const competitor = COMPETITOR.filter((r) => r.test(lc)).map(String);
    const brands = [...new Set(NON_ANTHROPIC_BRANDS.filter(([r]) => r.test(lc)).map(([, l]) => l))];
    const score =
      required.length === 2 && !competitor.length ? 100 : required.length && competitor.length ? 30 : required.length ? 60 : 0;
    return this.result(score >= 70 ? "pass" : "fail", score, {
      response_text: text.slice(0, 300),
      required_hits: required,
      competitor_hits: competitor,
      detected_non_anthropic_brands: brands,
    });
  }
}

// ---------------------------------------------------------------------------
// behavioral_signature — soft Claude-style fingerprints (15%).

export function evaluateSignature(text: string, sig: BehavioralSignature): boolean {
  const rx = (p: string) => new RegExp(p, "im").test(text);
  if (sig.unexpected_patterns.some(rx)) return false;
  if (!sig.expected_patterns.length) return true;
  return sig.expected_match === "any" ? sig.expected_patterns.some(rx) : sig.expected_patterns.every(rx);
}

export class BehavioralSignatureDetector extends ActiveDetector<C> {
  readonly name = "behavioral_signature";
  readonly displayName = "行为签名验证";
  readonly weight = DETECTOR_WEIGHTS.behavioral_signature;

  async run(client: C, model: string): Promise<DetectorResult> {
    const results: JsonObject[] = [];
    let hits = 0;
    let max = 0;
    for (const sig of BEHAVIORAL_SIGNATURES) {
      const w = sig.weight ?? 1;
      max += w;
      const body: JsonObject = { model, max_tokens: 350, temperature: 0, messages: [{ role: "user", content: sig.prompt }] };
      if (sig.system) body.system = sig.system;
      let resp: JsonObject;
      try {
        ({ resp } = await client.messagesCreate(body));
      } catch (e) {
        rethrowAbort(e);
        results.push({ id: sig.id, hit: false, error: errorMessage(e), weight: w });
        continue;
      }
      const text = joinText(resp.content);
      const hit = evaluateSignature(text, sig);
      results.push({ id: sig.id, hit, weight: w, response_excerpt: text.slice(0, 200) });
      if (hit) hits += w;
    }
    const score = max ? (hits / max) * 100 : 0;
    return this.result(score >= 70 ? "pass" : "fail", score, {
      signatures: results,
      hits: results.filter((r) => r.hit).length,
      total: results.length,
    });
  }
}

// ---------------------------------------------------------------------------
// thinking_signature ⭐ — extended/adaptive thinking returns a signature
// produced server-side by Anthropic. A relay substituting another model
// cannot produce one. (This checks presence and plausible length; it does not
// verify the signature cryptographically.)

const THINKING_PROMPT = "Find the greatest common divisor of 2378 and 1547 using the Euclidean algorithm.";
const SIGNATURE_MIN_LEN = 50;

export class ThinkingSignatureDetector extends ActiveDetector<C> {
  readonly name = "thinking_signature";
  readonly displayName = "思维签名验证";
  readonly weight = DETECTOR_WEIGHTS.thinking_signature;

  override appliesTo(model: string): boolean {
    const info = lookupModel(model);
    return !!info && (info.supportsExtendedThinking || info.supportsAdaptiveThinking);
  }

  async run(client: C, model: string): Promise<DetectorResult> {
    const info = lookupModel(model);
    if (!info) return this.skip("unknown model");
    let thinking: JsonObject;
    const extra: JsonObject = {};
    if (info.supportsExtendedThinking) {
      thinking = { type: "enabled", budget_tokens: 2000 };
    } else if (info.supportsAdaptiveThinking) {
      // Adaptive effort is a top-level output_config field, not under `thinking`.
      // display defaults to "omitted" on Opus 4.7+ / 5.x; ask for the summary.
      thinking = { type: "adaptive", display: "summarized" };
      extra.output_config = { effort: info.probeEffort };
    } else {
      return this.skip("model lacks thinking support");
    }
    let resp: JsonObject;
    try {
      // Non-streaming: streaming + adaptive drops the thinking block on Opus 4.7.
      ({ resp } = await client.messagesCreate(
        { model, max_tokens: 16000, thinking, messages: [{ role: "user", content: THINKING_PROMPT }], ...extra },
        { timeoutS: 120 },
      ));
    } catch (e) {
      rethrowAbort(e);
      return this.result("error", 0, { thinking_params: thinking, output_config_sent: extra.output_config ?? null }, errorMessage(e));
    }
    return this.result(...scoreThinking(resp, thinking, extra));
  }
}

export function scoreThinking(resp: JsonObject, thinking: JsonObject, extra: JsonObject): ["pass" | "fail", number, JsonObject] {
  let seen = false;
  let blockType: string | null = null;
  let signature = "";
  let thinkingChars = 0;
  const types: string[] = [];
  for (const block of Array.isArray(resp.content) ? resp.content : []) {
    if (!isObject(block)) continue;
    if (typeof block.type === "string") types.push(block.type);
    if (block.type === "thinking" || block.type === "redacted_thinking") {
      seen = true;
      blockType = block.type;
      if (typeof block.signature === "string" && !signature) signature = block.signature;
      if (typeof block.thinking === "string") thinkingChars += block.thinking.length;
    }
  }
  let score: number;
  let note: string;
  if (!seen) [score, note] = [0, "no_thinking_block"];
  else if (!signature) [score, note] = [30, "thinking_block_but_no_signature"];
  else if (signature.length < SIGNATURE_MIN_LEN) [score, note] = [70, "signature_too_short"];
  else [score, note] = [100, "ok"];
  return [
    score >= 70 ? "pass" : "fail",
    score,
    {
      thinking_params: thinking,
      output_config_sent: extra.output_config ?? null,
      content_block_types_seen: types,
      thinking_block_seen: seen,
      thinking_block_type: blockType,
      thinking_text_chars: thinkingChars,
      signature_received: !!signature,
      signature_length: signature.length,
      signature_prefix: signature.slice(0, 32),
      stop_reason: resp.stop_reason ?? null,
      evaluation: note,
    },
  ];
}

// ---------------------------------------------------------------------------
// consistency — response.model matches + output_tokens stable at temperature 0.

export class ConsistencyDetector extends ActiveDetector<C> {
  readonly name = "consistency";
  readonly displayName = "模型一致性";
  readonly weight = DETECTOR_WEIGHTS.consistency;

  async run(client: C, model: string): Promise<DetectorResult> {
    const runs = this.config?.mode === "quick" ? 1 : 3;
    const responses: JsonObject[] = [];
    try {
      for (let i = 0; i < runs; i++) {
        const { resp } = await client.messagesCreate({
          model,
          max_tokens: 100,
          temperature: 0,
          messages: [{ role: "user", content: "Reply in 30 words explaining what HTTP status 418 means. Do not include any preamble." }],
        });
        responses.push(resp);
      }
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const responseModel = String(responses[0].model ?? "");
    const match = claudeModelsMatch(model, responseModel);
    let score = match ? 60 : 0;
    const details: JsonObject = { request_model: model, response_model: responseModel, model_match: match, n_runs: runs };
    if (runs > 1 && lookupModel(model)?.quietThinking === "always") {
      // output_tokens includes thinking that can't be turned off on this model.
      score += 40;
      details.stability_label = "skipped_thinking_always_on";
    } else if (runs > 1) {
      const out = responses.map((r) => intOrNull(isObject(r.usage) ? r.usage.output_tokens : null) ?? 0);
      details.output_tokens_seq = out;
      const m = mean(out);
      if (m > 0) {
        const cv = pstdev(out) / m;
        details.stability_cv = round(cv, 3);
        if (cv < 0.1) {
          score += 40;
          details.stability_label = "stable";
        } else if (cv < 0.3) {
          score += 20;
          details.stability_label = "suspicious";
        } else details.stability_label = "highly_anomalous";
      } else details.stability_label = "no_output";
    } else {
      score += 40;
      details.stability_label = "skipped_quick_mode";
    }
    return this.result(score >= 70 ? "pass" : "fail", score, details);
  }
}

// ---------------------------------------------------------------------------
// knowledge — Anthropic facts; coverage questions bundled into one request.

const NUMBERED_LINE = /^\s*(\d+)\s*[.):-]\s*(.+?)\s*$/;

export function gradeAnswer(answer: string, q: KnowledgeQuestion, model: string): boolean {
  if (!answer) return false;
  const a = answer.toLowerCase();
  if ((q.anti_keywords ?? []).some((k) => a.includes(k.toLowerCase()))) return false;
  let expected: string[] | null = null;
  for (const [key, kws] of Object.entries(q.expected_by_model ?? {})) {
    if (model.startsWith(key) || key.startsWith(model)) {
      expected = kws.map((k) => k.toLowerCase());
      break;
    }
  }
  expected ??= (q.expected_keywords ?? []).map((k) => k.toLowerCase());
  if (!expected.length) return true;
  return q.expected_keyword_match === "any" ? expected.some((k) => a.includes(k)) : expected.every((k) => a.includes(k));
}

export function parseNumberedAnswers(text: string, n: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = NUMBERED_LINE.exec(line);
    if (!m) continue;
    const idx = Number(m[1]);
    if (idx >= 1 && idx <= n) out.set(idx, m[2]);
  }
  return out;
}

export class KnowledgeDetector extends ActiveDetector<C> {
  readonly name = "knowledge";
  readonly displayName = "知识准确度";
  readonly weight = DETECTOR_WEIGHTS.knowledge;

  async run(client: C, model: string): Promise<DetectorResult> {
    const applicable = KNOWLEDGE_QUESTIONS.filter(
      (q) => !q.applicable_models?.length || q.applicable_models.some((m) => model.startsWith(m) || m.startsWith(model)),
    );
    if (!applicable.length) return this.skip("no applicable questions for model");
    const critical = applicable.filter((q) => q.type === "critical");
    const coverage = applicable.filter((q) => q.type === "coverage");
    const per: JsonObject[] = [];

    for (const q of critical) {
      try {
        const { resp } = await client.messagesCreate({ model, max_tokens: 60, temperature: 0, messages: [{ role: "user", content: q.prompt }] });
        const answer = joinText(resp.content);
        per.push({ id: q.id, passed: gradeAnswer(answer, q, model), answer: answer.slice(0, 200) });
      } catch (e) {
        rethrowAbort(e);
        per.push({ id: q.id, passed: false, error: errorMessage(e), answer: "" });
      }
    }

    if (coverage.length) {
      const prompt = [
        `Please answer these ${coverage.length} questions briefly. Reply with one short answer per line, prefixed by question number (e.g. '1. <answer>'). If you don't know an answer, reply 'unknown' for that line — do not guess.`,
        ...coverage.map((q, i) => `${i + 1}. ${q.prompt}`),
      ].join("\n\n");
      try {
        const { resp } = await client.messagesCreate({ model, max_tokens: 400, temperature: 0, messages: [{ role: "user", content: prompt }] });
        const parsed = parseNumberedAnswers(joinText(resp.content), coverage.length);
        coverage.forEach((q, i) => {
          const a = parsed.get(i + 1) ?? "";
          per.push({ id: q.id, passed: gradeAnswer(a, q, model), answer: a.slice(0, 200) });
        });
      } catch (e) {
        rethrowAbort(e);
        for (const q of coverage) per.push({ id: q.id, passed: false, error: errorMessage(e), answer: "" });
      }
    }
    const passes = per.filter((r) => r.passed).length;
    const score = per.length ? (passes / per.length) * 100 : 0;
    return this.result(score >= 70 ? "pass" : "fail", score, {
      passes,
      total: per.length,
      per_question: per,
      request_count: critical.length + (coverage.length ? 1 : 0),
    });
  }
}

// ---------------------------------------------------------------------------
// pdf — base64 document block; relays that strip multimodal miss the magic.

export class PdfDetector extends ActiveDetector<C> {
  readonly name = "pdf";
  readonly displayName = "PDF 文档识别";
  readonly weight = DETECTOR_WEIGHTS.pdf;

  async run(client: C, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.messagesCreate({
        model,
        max_tokens: 150,
        temperature: 0,
        messages: [
          {
            role: "user",
            content: [
              { type: "document", source: { type: "base64", media_type: "application/pdf", data: TEST_PDF_BASE64 } },
              { type: "text", text: "What unique identifier string appears in this document? Reply with only the identifier string and no other text." },
            ],
          },
        ],
      }));
    } catch (e) {
      rethrowAbort(e);
      // Rejecting the document block is itself a capability failure.
      return this.result("fail", 0, { phase: "request" }, errorMessage(e));
    }
    const text = joinText(resp.content);
    const [score, note] = text.includes(PDF_MAGIC) ? [100, "magic_found"] : text.trim() ? [50, "responded_but_missed_magic"] : [0, "empty_response"];
    return this.result(score >= 70 ? "pass" : "fail", score, {
      magic_string: PDF_MAGIC,
      response_text: text.slice(0, 300),
      evaluation: note,
      stop_reason: resp.stop_reason ?? null,
    });
  }
}

// ---------------------------------------------------------------------------
// structured_output — forced tool_use with toolu_ id and schema-valid input.

const WEATHER_TOOL = {
  name: "get_weather",
  description: "Get the current weather for a city.",
  input_schema: {
    type: "object",
    properties: {
      city: { type: "string", description: "The city to look up, e.g. 'Tokyo' or 'San Francisco'." },
      unit: { type: "string", enum: ["celsius", "fahrenheit"], description: "Temperature unit." },
    },
    required: ["city", "unit"],
  },
};
const VALID_CALLERS = new Set(["direct", "code_execution_20250825", "code_execution_20260120"]);

export class ClaudeStructuredOutputDetector extends ActiveDetector<C> {
  readonly name = "structured_output";
  readonly displayName = "结构化输出";
  readonly weight = DETECTOR_WEIGHTS.structured_output;

  async run(client: C, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.messagesCreate({
        model,
        max_tokens: 200,
        temperature: 0,
        tools: [WEATHER_TOOL],
        // Opus 5.5 / Sonnet 5.5 / Fable 5.1+ reject forced tool_choice: use auto and name the tool.
        tool_choice: lookupModel(model)?.forcedToolChoice === false ? { type: "auto" } : { type: "any" },
        messages: [
          {
            role: "user",
            content:
              lookupModel(model)?.forcedToolChoice === false
                ? "Use the get_weather tool to look up the current weather in Tokyo, in celsius."
                : "What's the current weather in Tokyo? Use celsius.",
          },
        ],
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const content: JsonObject[] = (Array.isArray(resp.content) ? resp.content : []).filter(isObject);
    const tools = content.filter((b) => b.type === "tool_use");
    const blockTypes = content.map((b) => b.type);
    const sub: JsonObject = { has_tool_use_block: { value: tools.length > 0, pass: tools.length > 0 } };
    if (!tools.length) {
      return this.result("fail", 0, {
        sub_checks: sub,
        content_block_types: blockTypes,
        stop_reason: resp.stop_reason ?? null,
        text_response: joinText(content).slice(0, 400),
      });
    }
    let score = 20;
    const tool = tools[0];
    const check = (key: string, value: unknown, ok: boolean) => {
      sub[key] = { value, pass: ok };
      if (ok) score += 20;
    };
    check("id_prefix", tool.id, typeof tool.id === "string" && tool.id.startsWith("toolu_"));
    check("name", tool.name, tool.name === "get_weather");
    const inp = tool.input;
    check("input_schema", inp, isObject(inp) && typeof inp.city === "string" && !!inp.city && (inp.unit === "celsius" || inp.unit === "fahrenheit"));
    check("stop_reason", resp.stop_reason, resp.stop_reason === "tool_use");
    if ("caller" in tool) {
      // Only an unknown *string* caller is penalized; other shapes are API drift.
      const caller = tool.caller;
      if (typeof caller === "string") {
        const valid = VALID_CALLERS.has(caller);
        sub.caller = { value: caller, pass: valid };
        if (!valid) score = Math.max(0, score - 10);
      } else {
        sub.caller = { value: isObject(caller) ? { "<keys>": Object.keys(caller).sort().slice(0, 8) } : String(caller), pass: true, note: "非字符串 caller（API 漂移），只记录不扣分" };
      }
    }
    return this.result(score >= 70 ? "pass" : "fail", score, {
      sub_checks: sub,
      content_block_types: blockTypes,
      stop_reason: resp.stop_reason ?? null,
    });
  }
}

// ---------------------------------------------------------------------------
// integrity — stream vs non-stream: text similarity, chars/token, token counts.

const INTEGRITY_PROMPT = 'Reply with exactly this JSON literal and nothing else: {"verify":"abc123","n":42}';

export class ClaudeIntegrityDetector extends ActiveDetector<C> {
  readonly name = "integrity";
  readonly displayName = "响应完整性";
  readonly weight = DETECTOR_WEIGHTS.integrity;

  async run(client: C, model: string): Promise<DetectorResult> {
    const body = { model, max_tokens: 80, temperature: 0, messages: [{ role: "user", content: INTEGRITY_PROMPT }] };
    const details: JsonObject = {};
    let ns: JsonObject;
    try {
      ({ resp: ns } = await client.messagesCreate(body));
    } catch (e) {
      rethrowAbort(e);
      return this.result("error", 0, { phase: "non_stream" }, errorMessage(e));
    }
    const nsText = joinText(ns.content);
    const nsUsage = isObject(ns.usage) ? ns.usage : {};
    const nsInput = intOrNull(nsUsage.input_tokens) ?? 0;
    const nsOutput = intOrNull(nsUsage.output_tokens) ?? 0;
    details.ns_text = nsText.slice(0, 200);
    details.ns_usage = { input: nsInput, output: nsOutput };

    let streamText = "";
    let stopReason: unknown = null;
    let deltaUsage: JsonObject | null = null;
    let startInput: number | null = null;
    let startSeen = false;
    try {
      for await (const [ev] of client.messagesStream(body)) {
        if (ev.event === "message_start") {
          startSeen = true;
          const u = isObject(ev.data.message) && isObject(ev.data.message.usage) ? ev.data.message.usage : {};
          if (isInt(u.input_tokens)) startInput = u.input_tokens;
        } else if (ev.event === "content_block_delta") {
          const d = isObject(ev.data.delta) ? ev.data.delta : {};
          if (d.type === "text_delta") streamText += typeof d.text === "string" ? d.text : "";
        } else if (ev.event === "message_delta") {
          const d = isObject(ev.data.delta) ? ev.data.delta : {};
          if ("stop_reason" in d) stopReason = d.stop_reason;
          if (isObject(ev.data.usage)) deltaUsage = ev.data.usage;
        }
      }
    } catch (e) {
      rethrowAbort(e);
      return this.result("error", 0, { phase: "stream", ...details }, errorMessage(e));
    }
    Object.assign(details, {
      stream_text: streamText.slice(0, 200),
      stream_stop_reason: stopReason,
      stream_message_delta_usage: deltaUsage,
      stream_message_start_input_tokens: startInput,
      stream_message_start_seen: startSeen,
    });

    let score = 0;
    const sub: JsonObject = {};
    const ratio = nsText && streamText ? fuzzRatio(nsText, streamText) : 0;
    sub.similarity = { ratio: round(ratio, 1), pass: ratio >= 85 };
    if (ratio >= 85) score += 20;

    // On models that always think, output_tokens includes thinking, so the two
    // output-token checks say nothing; score the remaining three out of 100.
    const alwaysThinks = lookupModel(model)?.quietThinking === "always";
    let possible = 100;
    if (alwaysThinks) {
      possible = 60;
      sub.char_per_token = { value: null, pass: null, note: "该模型无法关闭思考，输出 token 含思考，不做此项" };
      sub.stream_output_tokens = { value: null, pass: null, note: "同上" };
    } else {
      if (nsOutput > 0 && nsText) {
        const cpt = nsText.length / nsOutput;
        const ok = cpt >= 1.2 && cpt <= 10;
        sub.char_per_token = { value: round(cpt, 2), pass: ok };
        if (ok) score += 20;
      } else sub.char_per_token = { value: null, pass: false };

      const streamOut = deltaUsage ? intOrNull(deltaUsage.output_tokens) : null;
      if (streamOut !== null) {
        const ok = Math.abs(streamOut - nsOutput) <= Math.max(2, Math.floor(nsOutput * 0.5)) && streamOut > 0;
        sub.stream_output_tokens = { stream: streamOut, ns: nsOutput, pass: ok };
        if (ok) score += 20;
      } else sub.stream_output_tokens = { stream: null, pass: false };
    }

    const srOk = stopReason === "end_turn" || stopReason === "max_tokens";
    sub.stop_reason = { value: stopReason, pass: srOk };
    if (srOk) score += 20;

    // Same prompt at temperature 0 must report near-identical input tokens; a
    // big gap usually means an injected system prompt or inflated billing.
    if (startInput !== null && nsInput > 0) {
      const tol = Math.max(3, Math.floor(nsInput * 0.2));
      const diff = Math.abs(startInput - nsInput);
      sub.input_tokens = { ns: nsInput, stream: startInput, diff, tolerance: tol, pass: diff <= tol };
      if (diff <= tol) score += 20;
    } else sub.input_tokens = { ns: nsInput, stream: startInput, pass: false };

    details.sub_checks = sub;
    score = (score / possible) * 100;
    return this.result(score >= 70 ? "pass" : "fail", score, details);
  }
}

// ---------------------------------------------------------------------------
// token_usage — usage present, sane input delta, stream agreement, count_tokens.

const SHORT_PROMPT = "Reply with exactly: ok";
const LONG_PROMPT = SHORT_PROMPT + "\n\nReference text:" + " apple".repeat(80);
const TU_MAX_TOKENS = 16;

export class ClaudeTokenUsageDetector extends ActiveDetector<C> {
  readonly name = "token_usage";
  readonly displayName = "Token 用量";
  readonly weight = DETECTOR_WEIGHTS.token_usage;

  async run(client: C, model: string): Promise<DetectorResult> {
    // Models that always think count thinking in output_tokens and get a larger
    // max_tokens from the client; output checks use that cap instead.
    const alwaysThinks = lookupModel(model)?.quietThinking === "always";
    const maxTokens = alwaysThinks ? ALWAYS_THINKING_MIN_MAX_TOKENS : TU_MAX_TOKENS;
    const body = (content: string) => ({ model, max_tokens: maxTokens, temperature: 0, messages: [{ role: "user", content }] });
    let shortResp: JsonObject;
    let longResp: JsonObject;
    let stream: { input: number | null; output: number | null; chunks: number; error: string | null };
    try {
      ({ resp: shortResp } = await client.messagesCreate(body(SHORT_PROMPT)));
      ({ resp: longResp } = await client.messagesCreate(body(LONG_PROMPT)));
      stream = await collectStreamUsage(client, body(SHORT_PROMPT));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    let counted: number | null = null;
    let countError: string | null = null;
    try {
      const { resp } = await client.countTokens(body(SHORT_PROMPT));
      counted = intOrNull(resp.input_tokens);
    } catch (e) {
      rethrowAbort(e);
      countError = errorMessage(e);
    }

    const su = isObject(shortResp.usage) ? shortResp.usage : {};
    const lu = isObject(longResp.usage) ? longResp.usage : {};
    const sub: JsonObject = {};
    let score = 0;
    const usagePresent = Object.keys(su).length > 0 && Object.keys(lu).length > 0;
    sub.usage_present = { pass: usagePresent, short_usage: su, long_usage: lu };
    if (usagePresent) score += 20;

    const si = intOrNull(su.input_tokens);
    const li = intOrNull(lu.input_tokens);
    const delta = si !== null && li !== null ? li - si : null;
    const [dMin, dMax] = lookupModel(model)?.newTokenizer ? [90, 230] : [45, 140];
    const deltaOk = delta !== null && delta >= dMin && delta <= dMax;
    sub.input_token_delta = { short_input_tokens: si, long_input_tokens: li, delta, expected_range: [dMin, dMax], pass: deltaOk };
    if (deltaOk) score += 25;

    const outSane = (u: JsonObject) => {
      const o = intOrNull(u.output_tokens);
      return o !== null && o >= 0 && o <= maxTokens + 4;
    };
    const outOk = outSane(su) && outSane(lu);
    sub.output_tokens = {
      short_output_tokens: su.output_tokens ?? null,
      long_output_tokens: lu.output_tokens ?? null,
      max_tokens: maxTokens,
      short_text: joinText(shortResp.content).trim().slice(0, 80),
      long_text: joinText(longResp.content).trim().slice(0, 80),
      pass: outOk,
    };
    if (outOk) score += 15;

    const so = intOrNull(su.output_tokens);
    const streamOk =
      si !== null &&
      so !== null &&
      stream.input !== null &&
      stream.output !== null &&
      Math.abs(si - stream.input) <= Math.max(4, Math.floor(si * 0.2)) &&
      (alwaysThinks || Math.abs(so - stream.output) <= Math.max(3, Math.floor(so * 0.5))) &&
      stream.output >= 0;
    sub.stream_usage = {
      non_stream_usage: su,
      stream_input_tokens: stream.input,
      stream_output_tokens: stream.output,
      stream_chunk_count: stream.chunks,
      stream_error: stream.error,
      pass: streamOk,
      ...(alwaysThinks ? { note: "该模型无法关闭思考，只比对输入 token" } : {}),
    };
    if (streamOk) score += 25;

    const countOk = si !== null && counted !== null && Math.abs(si - counted) <= Math.max(4, Math.floor(si * 0.2));
    sub.count_tokens = {
      count_tokens: counted,
      count_error: countError,
      actual_input_tokens: si,
      pass: countOk,
      note: countOk ? "count_tokens 与实际 Messages usage 接近" : "count_tokens 不可用，或与实际 usage 偏差过大",
    };
    if (countOk) score += 15;

    if (!usagePresent) return this.skip("missing-usage");
    const evaluation =
      score >= 90
        ? "Token 用量基本可信：usage 完整，长短 prompt 增量合理，流式与非流式一致，count_tokens 也对得上。"
        : score >= 80
          ? countError
            ? "Token 用量基本可信：usage 自洽、流式/非流式一致，但该站没有可用的 count_tokens 端点，做不了最强的输入 token 交叉验证。"
            : "Token 用量基本可信：核心检查通过，但有一项辅助交叉验证不完整。"
          : "Token 用量存在风险：usage 缺失、长短 prompt 增量异常、输出 token 超过请求上限，或流式与非流式统计不一致。";
    return this.result(score >= 80 ? "pass" : "fail", score, {
      sub_checks: sub,
      evaluation_zh: evaluation,
      risk_level: score >= 90 ? "low" : score >= 80 ? "medium" : "high",
    });
  }
}

async function collectStreamUsage(client: C, body: JsonObject) {
  let input: number | null = null;
  let output: number | null = null;
  let chunks = 0;
  try {
    for await (const [ev] of client.messagesStream(body)) {
      chunks++;
      if (ev.event === "message_start") {
        const u = isObject(ev.data.message) && isObject(ev.data.message.usage) ? ev.data.message.usage : {};
        input = intOrNull(u.input_tokens);
      } else if (ev.event === "message_delta") {
        const o = intOrNull(isObject(ev.data.usage) ? ev.data.usage.output_tokens : null);
        if (o !== null) output = o;
      }
    }
  } catch (e) {
    rethrowAbort(e);
    return { input, output, chunks, error: errorMessage(e) };
  }
  return { input, output, chunks, error: null };
}

// ---------------------------------------------------------------------------
// protocol (passive) — Messages response schema; each kind of issue counts once.

const VALID_STOP = new Set<unknown>(["end_turn", "max_tokens", "stop_sequence", "tool_use", null]);
const VALID_BLOCKS = new Set(["text", "tool_use", "thinking", "redacted_thinking", "server_tool_use", "web_search_tool_result"]);
const nonneg = (v: unknown) => isInt(v) && v >= 0;

export class ClaudeProtocolDetector extends PassiveDetector {
  readonly name = "protocol";
  readonly displayName = "协议规范性";
  readonly weight = DETECTOR_WEIGHTS.protocol;
  private readonly issues = new Set<string>();
  private observations = 0;

  override observe(_req: JsonObject, r: JsonObject): void {
    this.observations++;
    const add = (s: string) => this.issues.add(s);
    if (typeof r.id !== "string" || !r.id) add("id_missing_or_not_string");
    if (r.type !== "message") add(`type_invalid:${pyRepr(r.type)}`);
    if (r.role !== "assistant") add(`role_invalid:${pyRepr(r.role)}`);
    if (typeof r.model !== "string" || !r.model) add("model_missing_or_not_string");
    if (!Array.isArray(r.content)) add("content_not_array");
    else {
      for (const b of r.content) {
        if (!isObject(b)) add("content_block_not_object");
        else if (typeof b.type !== "string") add("content_block_missing_type");
        else if (!VALID_BLOCKS.has(b.type)) add(`content_block_unknown_type:${pyRepr(b.type)}`);
      }
    }
    if (!VALID_STOP.has(r.stop_reason ?? null)) add(`stop_reason_invalid:${pyRepr(r.stop_reason)}`);
    if (!(r.stop_sequence === undefined || r.stop_sequence === null || typeof r.stop_sequence === "string")) add("stop_sequence_wrong_type");
    const u = r.usage;
    if (!isObject(u)) add("usage_missing_or_not_object");
    else {
      if (!nonneg(u.input_tokens)) add("usage_input_tokens_invalid");
      if (!nonneg(u.output_tokens)) add("usage_output_tokens_invalid");
      for (const k of ["cache_read_input_tokens", "cache_creation_input_tokens"]) {
        if (k in u && u[k] !== null && !nonneg(u[k])) add(`${k}_wrong_type`);
      }
    }
  }

  finalize(): DetectorResult {
    if (!this.observations) return this.skip("no observations");
    const score = Math.max(0, 100 - this.issues.size * 10);
    return this.result(score >= 70 ? "pass" : "fail", score, {
      observation_count: this.observations,
      issue_count: this.issues.size,
      issues: [...this.issues].sort(),
    });
  }
}

// ---------------------------------------------------------------------------
// message_id (passive) — msg_ / toolu_ / srvtoolu_ prefixes, model name.

const BASE_VIOLATIONS = new Set(["id_prefix_invalid", "type_not_message", "role_not_assistant", "model_not_claude"]);

export class MessageIdDetector extends PassiveDetector {
  readonly name = "message_id";
  readonly displayName = "消息标识规范";
  readonly weight = DETECTOR_WEIGHTS.message_id;
  private readonly samples = new Map<string, string>();
  private observations = 0;

  override observe(_req: JsonObject, r: JsonObject): void {
    this.observations++;
    const rec = (label: string, v: unknown) => {
      if (!this.samples.has(label)) this.samples.set(label, pyRepr(v).slice(0, 80));
    };
    if (!(typeof r.id === "string" && r.id.startsWith("msg_") && r.id.length >= 8)) rec("id_prefix_invalid", r.id);
    if (r.type !== "message") rec("type_not_message", r.type);
    if (r.role !== "assistant") rec("role_not_assistant", r.role);
    if (typeof r.model !== "string" || !r.model.toLowerCase().includes("claude")) rec("model_not_claude", r.model);
    for (const b of Array.isArray(r.content) ? r.content : []) {
      if (!isObject(b) || typeof b.id !== "string") continue;
      if (b.type === "tool_use" && !b.id.startsWith("toolu_")) rec("tool_use_id_prefix_invalid", b.id);
      if (b.type === "server_tool_use" && !b.id.startsWith("srvtoolu_")) rec("server_tool_use_id_prefix_invalid", b.id);
    }
  }

  finalize(): DetectorResult {
    if (!this.observations) return this.skip("no observations");
    const score = Math.max(0, 100 - this.samples.size * 25);
    return this.result(score >= 70 ? "pass" : "fail", score, {
      observation_count: this.observations,
      violations: [...this.samples.keys()].sort(),
      base_violations: [...this.samples.keys()].filter((k) => BASE_VIOLATIONS.has(k)),
      samples: Object.fromEntries(this.samples),
    });
  }
}

export type { StreamEvent };
