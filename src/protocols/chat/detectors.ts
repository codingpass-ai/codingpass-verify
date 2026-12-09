// Chat Completions detectors shared by the OpenAI and Gemini protocols.
// Ported from Veridrop protocols/openai/detectors/* and
// protocols/gemini/detectors/* (AGPL-3.0). Where the two upstream variants
// differ (token budgets, thresholds, wording) the difference is a constructor
// parameter here.

import { ActiveDetector } from "../../core/detector";
import { ApiError } from "../../core/http";
import type { DetectorResult, JsonObject } from "../../core/types";
import { errorMessage, intOrNull, isObject, mean, normalizeText, pstdev, rethrowAbort, round } from "../../core/util";
import {
  collectStream,
  finishReason,
  messageText,
  toolCalls,
  usageOf,
  type ChatClient,
} from "./client";

// ---------------------------------------------------------------------------
// basic_request

export class BasicRequestDetector extends ActiveDetector<ChatClient> {
  readonly name = "basic_request";
  readonly displayName = "基础请求";
  readonly weight = 15;

  constructor(private readonly flavour: "openai" | "gemini") {
    super();
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        // Gemini 3 thinks by default and burns ~32 tokens before any text.
        max_completion_tokens: this.flavour === "openai" ? 96 : 64,
        temperature: 0,
        messages: [
          {
            role: "user",
            content: this.flavour === "openai" ? "Reply only with the single word: pong" : "Reply with exactly: pong",
          },
        ],
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const text = messageText(resp);
    const finish = finishReason(resp);
    const usage = resp.usage;
    const ok = text.toLowerCase().includes("pong");
    let score: number;
    const details: JsonObject = {
      response_text: text.slice(0, 300),
      object: resp.object,
      model: resp.model,
      finish_reason: finish,
      usage,
    };
    if (this.flavour === "openai") {
      const exhausted = reasoningBudgetExhausted(usage, finish, text);
      details.reasoning_budget_exhausted = exhausted;
      score = ok ? 100 : text ? 80 : exhausted ? 75 : 0;
    } else {
      details.id = resp.id;
      score = ok ? 100 : text ? 50 : 0;
    }
    return this.result(score >= 70 ? "pass" : "fail", score, details);
  }
}

function reasoningBudgetExhausted(usage: unknown, finish: unknown, text: string): boolean {
  if (text || finish !== "length" || !isObject(usage)) return false;
  const completion = intOrNull(usage.completion_tokens);
  const details = usage.completion_tokens_details;
  if (completion === null || completion <= 0 || !isObject(details)) return false;
  const reasoning = intOrNull(details.reasoning_tokens);
  return reasoning !== null && reasoning >= completion;
}

// ---------------------------------------------------------------------------
// model_consistency (OpenAI) / model_info (Gemini)

export class ModelConsistencyDetector extends ActiveDetector<ChatClient> {
  readonly name: string;
  readonly displayName: string;
  readonly weight = 15;

  constructor(
    private readonly flavour: "openai" | "gemini",
    private readonly modelsMatch: (req: string, resp: string) => boolean,
  ) {
    super();
    this.name = flavour === "openai" ? "model_consistency" : "model_info";
    this.displayName = flavour === "openai" ? "模型一致性" : "模型响应形状";
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    const runs = this.config?.mode === "quick" ? 1 : 3;
    const responses: JsonObject[] = [];
    try {
      for (let i = 0; i < runs; i++) {
        const { resp } = await client.chatCompletionsCreate({
          model,
          max_completion_tokens: 60,
          temperature: 0,
          messages: [{ role: "user", content: "In one sentence, explain HTTP status 418." }],
        });
        responses.push(resp);
      }
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const first = responses[0];
    const responseModel = String(first.model ?? "");
    const match = this.modelsMatch(model, responseModel);
    let score = match ? 60 : 0;
    const details: JsonObject = { request_model: model, response_model: responseModel, model_match: match, n_runs: runs };
    if (this.flavour === "gemini") {
      details.response_id = first.id;
      details.response_object = first.object;
    }
    if (runs === 1) {
      score += 40;
      details.stability_label = "skipped_quick_mode";
    } else {
      const tokens = responses.map((r) => intOrNull(usageOf(r).completion_tokens) ?? 0);
      details.completion_tokens_seq = tokens;
      const m = mean(tokens);
      if (m) {
        const cv = pstdev(tokens) / m;
        details.stability_cv = round(cv, 3);
        if (cv < 0.1) {
          score += 40;
          details.stability_label = "stable";
        } else if (cv < 0.3) {
          score += 20;
          details.stability_label = "suspicious";
        } else {
          details.stability_label = "highly_anomalous";
        }
      } else {
        details.stability_label = "no_completion_usage";
      }
    }
    return this.result(score >= 70 ? "pass" : "fail", score, details);
  }
}

// ---------------------------------------------------------------------------
// function_calling

const TOOL_NAME = "get_current_weather";
const TOOL_DEF = {
  type: "function",
  function: {
    name: TOOL_NAME,
    description: "Get current weather for a city.",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string" },
        unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      },
      required: ["city", "unit"],
      additionalProperties: false,
    },
  },
};

export class FunctionCallingDetector extends ActiveDetector<ChatClient> {
  readonly name = "function_calling";
  readonly displayName = "函数调用";
  readonly weight = 15;

  /** GPT-6 family: function calling only via the Responses API. */
  private async viaResponses(client: ChatClient, model: string, chatError: ApiError): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.responsesCreate({
        model,
        max_output_tokens: 512,
        input: "Use get_current_weather for Boston, MA in celsius. Do not answer directly.",
        tools: [{ type: "function", name: TOOL_NAME, description: TOOL_DEF.function.description, parameters: TOOL_DEF.function.parameters, strict: true }],
        tool_choice: { type: "function", name: TOOL_NAME },
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e), { chat_completions_error: chatError.body.slice(0, 300) });
    }
    const { score, sub } = scoreResponsesFunctionCall(resp);
    return this.result(score >= 70 ? "pass" : "fail", score, {
      api: "responses",
      chat_completions_error: chatError.body.slice(0, 300),
      sub_checks: sub,
      evaluation_zh:
        score >= 70
          ? "该模型在 Chat Completions 上要求改用 Responses API；通过 Responses 的函数调用正常（function_call、call_ 前缀、函数名和参数 JSON 都符合规范）。"
          : "该模型要求改用 Responses API，但通过 Responses 发起的函数调用没有得到规范的 function_call。",
    });
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        // Reasoning models spend part of the budget thinking before the call.
        max_completion_tokens: 512,
        temperature: 0,
        messages: [{ role: "user", content: "Use get_current_weather for Boston, MA in celsius. Do not answer directly." }],
        tools: [TOOL_DEF],
        tool_choice: { type: "function", function: { name: TOOL_NAME } },
      }));
    } catch (e) {
      rethrowAbort(e);
      // GPT-6 family: function calling only via the Responses API ("请改用 Responses").
      if (e instanceof ApiError && /responses/i.test(e.body)) return this.viaResponses(client, model, e);
      return this.errorResult(errorMessage(e));
    }
    const sub: JsonObject = {};
    const calls = toolCalls(resp);
    sub.has_tool_call = { value: calls.length > 0, pass: calls.length > 0 };
    if (!calls.length) {
      return this.result("fail", 0, {
        sub_checks: sub,
        finish_reason: finishReason(resp),
        message_text: messageText(resp).slice(0, 300),
        evaluation_zh: "函数调用没有真正生效：请求强制了 tool_choice，但响应里没有 tool_calls。中转站可能没有透传 OpenAI 的 tools 字段。",
      });
    }
    let score = 20;
    const call = calls[0];
    const cid = call.id;
    let ok = typeof cid === "string" && cid.startsWith("call_");
    sub.id_prefix = { value: cid, pass: ok };
    if (ok) score += 20;

    ok = call.type === "function";
    sub.type = { value: call.type, pass: ok };
    if (ok) score += 20;

    const fn = isObject(call.function) ? call.function : {};
    ok = fn.name === TOOL_NAME;
    sub.name = { value: fn.name, pass: ok };
    if (ok) score += 20;

    let parsed: unknown = null;
    if (typeof fn.arguments === "string") {
      try {
        parsed = JSON.parse(fn.arguments);
      } catch {
        parsed = null;
      }
    }
    ok = isObject(parsed) && typeof parsed.city === "string" && (parsed.unit === "celsius" || parsed.unit === "fahrenheit");
    sub.arguments_json = { value: parsed ?? fn.arguments, pass: ok };
    if (ok) score += 20;

    return this.result(score >= 70 ? "pass" : "fail", score, {
      sub_checks: sub,
      finish_reason: finishReason(resp),
      evaluation_zh:
        score >= 70
          ? "函数调用正常：tool_calls、call_ 前缀 ID、函数名和 arguments JSON 都符合 OpenAI 规范。"
          : "函数调用部分通过：返回了 tool_calls，但部分子字段不符合 OpenAI 规范。",
    });
  }
}

// ---------------------------------------------------------------------------
// function_calling via the Responses API (models that reject tools on Chat Completions)

export function scoreResponsesFunctionCall(resp: JsonObject): { score: number; sub: JsonObject } {
  const items = (Array.isArray(resp.output) ? resp.output : []).filter(isObject);
  const call = items.find((i: JsonObject) => i.type === "function_call");
  const sub: JsonObject = { has_function_call: { value: !!call, pass: !!call } };
  if (!call) return { score: 0, sub };
  let score = 20;
  const check = (k: string, value: unknown, ok: boolean) => {
    sub[k] = { value, pass: ok };
    if (ok) score += 20;
  };
  check("call_id_prefix", call.call_id, typeof call.call_id === "string" && call.call_id.startsWith("call_"));
  check("status", call.status ?? null, call.status === undefined || call.status === "completed");
  check("name", call.name, call.name === TOOL_NAME);
  let parsed: unknown = null;
  try {
    parsed = typeof call.arguments === "string" ? JSON.parse(call.arguments) : null;
  } catch {
    parsed = null;
  }
  check("arguments_json", parsed ?? call.arguments, isObject(parsed) && typeof parsed.city === "string" && (parsed.unit === "celsius" || parsed.unit === "fahrenheit"));
  return { score, sub };
}


// ---------------------------------------------------------------------------
// structured_output

const FENCED_JSON_RE = /```(?:json)?\s*\{/i;

export class StructuredOutputDetector extends ActiveDetector<ChatClient> {
  readonly name = "structured_output";
  readonly displayName = "结构化输出";
  readonly weight = 15;

  constructor(private readonly flavour: "openai" | "gemini") {
    super();
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    const nonce = this.flavour === "openai" ? "openai-detector" : "gemini-detector";
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        // Gemini 3 spends 100-150 reasoning tokens on schema-conditioned prompts.
        // Reasoning tokens come out of this budget (GPT-5+/6, Gemini 3+).
        max_completion_tokens: this.flavour === "openai" ? 512 : 384,
        temperature: 0,
        messages: [{ role: "user", content: `Return JSON matching the schema with ok=true and nonce="${nonce}".` }],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "detector_result",
            strict: true,
            schema: {
              type: "object",
              properties: { ok: { type: "boolean" }, nonce: { type: "string" } },
              required: ["ok", "nonce"],
              additionalProperties: false,
            },
          },
        },
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const text = messageText(resp);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const okJson = isObject(parsed);
    const okSchema = isObject(parsed) && parsed.ok === true && parsed.nonce === nonce;
    const finish = finishReason(resp);
    const markdown = FENCED_JSON_RE.test(text);
    let score = 0;
    if (okJson) score += 40;
    if (okSchema) score += 50;
    if (finish === "stop" || finish === null) score += 10;
    const evaluation = okSchema
      ? "结构化输出正常：返回内容是纯 JSON，且字段符合 schema。"
      : markdown
        ? "请求带了 response_format=json_schema strict=true，但返回的是 Markdown 代码块包着的 JSON。说明参数可能被透传了，但后端模型没有真正执行 strict 模式 —— 常见于把请求转给了非 GPT 模型。"
        : "请求带了 response_format=json_schema strict=true，但返回内容不能按 JSON schema 解析，中转站很可能没有透传这个参数。";
    return this.result(score >= 70 ? "pass" : "fail", score, {
      response_text: text.slice(0, 300),
      parsed: okJson ? parsed : null,
      json_parse: okJson,
      schema_match: okSchema,
      markdown_json_seen: markdown,
      finish_reason: finish,
      evaluation_zh: evaluation,
    });
  }
}

// ---------------------------------------------------------------------------
// integrity (stream vs non-stream)

const STREAM_PROMPT = "Reply with exactly: veridrop stream check";

export class IntegrityDetector extends ActiveDetector<ChatClient> {
  readonly name = "integrity";
  readonly displayName: string;
  readonly weight = 15;

  constructor(
    private readonly flavour: "openai" | "gemini",
    /** Domestic models: larger budget (they think first) and the upstream label. */
    private readonly opts: { maxTokens?: number; displayName?: string } = {},
  ) {
    super();
    this.displayName = opts.displayName ?? "流式一致性";
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    const maxTokens = this.opts.maxTokens ?? (this.flavour === "openai" ? 32 : 128);
    const base = { model, max_completion_tokens: maxTokens, temperature: 0, messages: [{ role: "user", content: STREAM_PROMPT }] };
    const details: JsonObject = {};
    let nonStream: JsonObject;
    let stream;
    try {
      ({ resp: nonStream } = await client.chatCompletionsCreate(base));
      stream = await collectStream(client, { ...base, stream_options: { include_usage: true } });
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    if (stream.error) {
      // Some relays reject stream_options; retry once without it.
      details.stream_options_error = stream.error;
      try {
        stream = await collectStream(client, base);
      } catch (e) {
        rethrowAbort(e);
        return this.errorResult(errorMessage(e), details);
      }
    }
    const nonText = messageText(nonStream).trim();
    const streamText = stream.text.trim();
    const nonFinish = finishReason(nonStream);
    const streamFinish = stream.finishReason;
    const nonUsage = usageOf(nonStream);
    const streamUsage = stream.usage ?? {};

    const textMatch = normalizeText(nonText) === normalizeText(streamText);
    const finishMatch =
      streamFinish === nonFinish || streamFinish === null || nonFinish === null;
    const usageMatch = this.flavour === "openai" ? openaiUsageClose(nonUsage, streamUsage) : geminiUsageClose(nonUsage, streamUsage, 1);

    let score = 0;
    if (nonText) score += 15;
    if (streamText) score += 20;
    if (textMatch) score += 30;
    if (finishMatch) score += 15;
    if (Object.keys(streamUsage).length) score += 10;
    if (usageMatch) score += 10;

    Object.assign(details, {
      non_stream_text: nonText.slice(0, 300),
      stream_text: streamText.slice(0, 300),
      text_match: textMatch,
      non_stream_finish_reason: nonFinish,
      stream_finish_reason: streamFinish,
      finish_match: finishMatch,
      non_stream_usage: nonUsage,
      stream_usage: streamUsage,
      usage_match: usageMatch,
      stream_chunk_count: stream.chunkCount,
      evaluation_zh:
        score >= 70
          ? "流式与非流式响应基本一致：文本、结束原因和 usage 对得上。"
          : "流式与非流式在文本、结束原因或 usage 上没有对齐，中转站可能在两条路径上做了不同处理。",
    });
    return this.result(score >= 70 ? "pass" : "fail", score, details);
  }
}

/** Prompt tokens within 1; stream completion positive and not over-reported (reasoning models vary). */
function openaiUsageClose(left: JsonObject, right: JsonObject): boolean {
  if (!Object.keys(left).length || !Object.keys(right).length) return false;
  const lp = intOrNull(left.prompt_tokens);
  const rp = intOrNull(right.prompt_tokens);
  if (lp === null || rp === null || Math.abs(lp - rp) > 1) return false;
  const lc = intOrNull(left.completion_tokens);
  const rc = intOrNull(right.completion_tokens);
  if (lc === null || rc === null || rc <= 0) return false;
  const over = Math.max(2, Math.floor(Math.max(lc, 1) * 0.5));
  return rc <= lc + over;
}

/** At least 2 of prompt/completion/total within `tol`. */
function geminiUsageClose(left: JsonObject, right: JsonObject, tol: number): boolean {
  if (!Object.keys(left).length || !Object.keys(right).length) return false;
  let matched = 0;
  for (const k of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    const l = intOrNull(left[k]);
    const r = intOrNull(right[k]);
    if (l !== null && r !== null && Math.abs(l - r) <= tol) matched++;
  }
  return matched >= 2;
}

// ---------------------------------------------------------------------------
// token_billing (OpenAI) / token_usage (Gemini)

const SHORT_PROMPT = "Reply with exactly: ok";
const LONG_PROMPT = SHORT_PROMPT + "\n\nReference text:" + " apple".repeat(80);

export class TokenUsageDetector extends ActiveDetector<ChatClient> {
  readonly name: string;
  readonly displayName: string;
  readonly weight = 10;
  private readonly maxTokens: number;
  private readonly deltaMax: number;
  private readonly passAt: number;

  constructor(private readonly flavour: "openai" | "gemini") {
    super();
    this.name = flavour === "openai" ? "token_billing" : "token_usage";
    this.displayName = flavour === "openai" ? "Token 计费" : "Token 用量";
    // Gemini 3 thinks by default; 8 tokens would end every probe at finish_reason=length.
    this.maxTokens = flavour === "openai" ? 8 : 128;
    this.deltaMax = flavour === "openai" ? 130 : 140;
    this.passAt = flavour === "openai" ? 90 : 80;
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    const body = (content: string) => ({
      model,
      max_completion_tokens: this.maxTokens,
      temperature: 0,
      messages: [{ role: "user", content }],
    });
    let shortResp: JsonObject;
    let longResp: JsonObject;
    let stream;
    try {
      ({ resp: shortResp } = await client.chatCompletionsCreate(body(SHORT_PROMPT)));
      ({ resp: longResp } = await client.chatCompletionsCreate(body(LONG_PROMPT)));
      stream = await collectStream(client, { ...body(SHORT_PROMPT), stream_options: { include_usage: true } });
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const shortUsage = usageOf(shortResp);
    const longUsage = usageOf(longResp);
    const streamUsage = stream.usage ?? {};
    const hasStreamUsage = Object.keys(streamUsage).length > 0;

    const sub: JsonObject = {};
    let score = 0;

    const usagePresent = Object.keys(shortUsage).length > 0 && Object.keys(longUsage).length > 0;
    sub.usage_present = { pass: usagePresent, short_usage: shortUsage, long_usage: longUsage };
    if (usagePresent) score += 20;

    const slack = this.flavour === "openai" ? 0 : 5;
    const arithmetic = (u: JsonObject) => {
      const p = intOrNull(u.prompt_tokens);
      const c = intOrNull(u.completion_tokens);
      const t = intOrNull(u.total_tokens);
      return p !== null && c !== null && t !== null && Math.abs(t - (p + c)) <= slack;
    };
    const arithmeticOk = arithmetic(shortUsage) && arithmetic(longUsage) && (!hasStreamUsage || arithmetic(streamUsage));
    sub.usage_arithmetic = { pass: arithmeticOk, note: "total_tokens 应等于 prompt_tokens + completion_tokens" };
    if (arithmeticOk) score += 20;

    const sp = intOrNull(shortUsage.prompt_tokens);
    const lp = intOrNull(longUsage.prompt_tokens);
    const delta = sp !== null && lp !== null ? lp - sp : null;
    const deltaOk = delta !== null && delta >= 45 && delta <= this.deltaMax;
    sub.prompt_token_delta = {
      short_prompt_tokens: sp,
      long_prompt_tokens: lp,
      delta,
      expected_range: [45, this.deltaMax],
      pass: deltaOk,
    };
    if (deltaOk) score += 25;

    const completionSane = (u: JsonObject) => {
      const c = intOrNull(u.completion_tokens);
      if (c === null) return false;
      // OpenAI: tiny fixed output must stay tiny. Gemini: thinking tokens may
      // fill the whole budget, only values above the cap are suspicious.
      return this.flavour === "openai" ? c > 0 && c <= 12 : c >= 0 && c <= this.maxTokens + 5;
    };
    const completionOk = completionSane(shortUsage) && completionSane(longUsage);
    sub.completion_tokens = {
      short_completion_tokens: shortUsage.completion_tokens,
      long_completion_tokens: longUsage.completion_tokens,
      short_text: messageText(shortResp).trim().slice(0, 80),
      long_text: messageText(longResp).trim().slice(0, 80),
      pass: completionOk,
    };
    if (completionOk) score += 15;

    let streamOk = false;
    let streamNote = "";
    if (!hasStreamUsage) {
      streamNote = "接口没有返回流式 usage，无法用流式结果交叉验证";
    } else if (this.flavour === "openai") {
      streamOk = openaiUsageClose(shortUsage, streamUsage) && (intOrNull(streamUsage.completion_tokens) ?? 99) <= 12;
    } else {
      streamOk = geminiUsageClose(shortUsage, streamUsage, 2);
      streamNote = streamOk ? "stream 与 non-stream 的 usage 接近" : "stream 与 non-stream 的 usage 偏差超出容忍";
    }
    sub.stream_usage = {
      non_stream_usage: shortUsage,
      stream_usage: streamUsage,
      stream_chunk_count: stream.chunkCount,
      stream_error: stream.error,
      pass: streamOk,
      note: streamNote,
    };
    if (streamOk) score += 20;

    if (this.flavour === "openai") {
      // Upstream can also compare against usage ranges collected from the
      // official API with its own key; the extension has no such key.
      sub.normal_usage = { comparison_available: false, pass: true, score: 100, note: "仅做本次响应自洽检查" };
      const passed = Object.values(sub).filter((v) => isObject(v) && v.pass).length;
      if (!usagePresent || passed <= 1) return this.skip("insufficient-token-usage");
      const evaluation =
        score >= 90
          ? "Token 数基本可信：usage 加法自洽，加长文本带来的 token 增量合理，流式和非流式统计也能对上。"
          : score >= 70
            ? hasStreamUsage
              ? "Token 数有偏差：有部分检查没有对上，留意是否存在额外提示词、适配层统计误差或轻微多算。"
              : "Token 数有偏差：基础统计基本可用，但接口没有给出流式 usage，无法做更强的交叉验证。"
            : "Token 数明显异常：usage 字段、token 增量或流式/非流式统计存在明显问题，有虚报或统计错误风险。";
      return this.result(score >= this.passAt ? "pass" : "fail", score, {
        sub_checks: sub,
        risk_level: score >= 90 ? "low" : score >= 70 ? "medium" : "high",
        evaluation_zh: evaluation,
      });
    }
    const evaluation =
      score >= 80
        ? "Token 用量基本可信：usage 字段完整，total = prompt + completion 自洽，长 prompt 增量合理。"
        : !usagePresent
          ? "Token 用量无法判断：接口没有返回完整 usage 字段。"
          : "Token 用量存在风险：usage 不自洽，或长短 prompt 的 token 增量不合理，或流式与非流式不一致。";
    return this.result(score >= this.passAt ? "pass" : "fail", score, { sub_checks: sub, evaluation_zh: evaluation });
  }
}

