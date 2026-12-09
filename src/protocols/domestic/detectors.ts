// Detectors for domestic (Chinese) models served over the OpenAI-compatible
// Chat Completions interface. Check names follow veridrop.app/domestic; the
// logic is ours (that detector is not in the open-source repo).
//
// What these can catch: another vendor's model behind the name, fake usage,
// stripped tools / JSON mode, broken streaming. What they cannot reliably
// catch: a cheaper model of the *same* vendor (e.g. flash served as pro),
// unless the relay leaves the real name in the `model` field.

import { ActiveDetector, PassiveDetector } from "../../core/detector";
import type { DetectorResult, JsonObject } from "../../core/types";
import { errorMessage, intOrNull, isObject, rethrowAbort, sameModelAllowingSnapshot } from "../../core/util";
import { collectStream, finishReason, messageText, toolCalls, usageOf, type ChatClient } from "../chat/client";
import { foreignBrands, type Vendor } from "./vendors";

/** Thinking models answer only after reasoning; leave room so the answer isn't cut off. */
export const DOMESTIC_MAX_TOKENS = 1024;

const WEIGHTS = {
  basic_request: 10,
  model_consistency: 15,
  vendor_identity: 15,
  vendor_fingerprint: 15,
  token_usage: 15,
  function_calling: 10,
  structured_output: 10,
  integrity: 10,
};

function reasoningText(resp: JsonObject): string {
  const first = Array.isArray(resp.choices) ? resp.choices[0] : null;
  const msg = isObject(first) && isObject(first.message) ? first.message : {};
  return typeof msg.reasoning_content === "string" ? msg.reasoning_content : "";
}

// ---------------------------------------------------------------------------
// 基础请求

export class DomesticBasicRequestDetector extends ActiveDetector<ChatClient> {
  readonly name = "basic_request";
  readonly displayName = "基础请求";
  readonly weight = WEIGHTS.basic_request;

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        max_completion_tokens: DOMESTIC_MAX_TOKENS,
        messages: [{ role: "user", content: "只回复一个英文单词：pong" }],
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const text = messageText(resp);
    const reasoning = reasoningText(resp);
    const ok = text.toLowerCase().includes("pong");
    // Spent the budget thinking: the interface works, the answer was cut off.
    const exhausted = !text && finishReason(resp) === "length" && !!reasoning;
    const score = ok ? 100 : text ? 80 : exhausted ? 75 : 0;
    return this.result(score >= 70 ? "pass" : "fail", score, {
      response_text: text.slice(0, 300),
      reasoning_chars: reasoning.length,
      model: resp.model ?? null,
      finish_reason: finishReason(resp),
      usage: resp.usage ?? null,
    });
  }
}

// ---------------------------------------------------------------------------
// 型号一致性 (passive): every response's `model` field vs the requested name.

export class DomesticModelConsistencyDetector extends PassiveDetector {
  readonly name = "model_consistency";
  readonly displayName = "型号一致性";
  readonly weight = WEIGHTS.model_consistency;
  private readonly seen = new Map<string, number>();
  private requested = "";

  /** `officialModel`: a relay may answer with the official name of the model it was asked for. */
  constructor(
    private readonly vendor: Vendor,
    private readonly officialModel?: string,
  ) {
    super();
  }

  override observe(request: JsonObject, response: JsonObject): void {
    this.requested = String(request.model ?? this.requested);
    const m = typeof response.model === "string" ? response.model : "";
    this.seen.set(m, (this.seen.get(m) ?? 0) + 1);
  }

  finalize(): DetectorResult {
    if (!this.seen.size) return this.skip("no-observations");
    const canon = (s: string) => s.trim().toLowerCase().replace(/^.*\//, "").replace(/[._]/g, "-");
    const issues: JsonObject[] = [];
    for (const [m, count] of this.seen) {
      if (!m) {
        issues.push({ severity: "major", code: "model_missing", message: "响应没有 model 字段", count });
        continue;
      }
      if (sameModelAllowingSnapshot(canon(this.requested), canon(m))) continue;
      if (this.officialModel && sameModelAllowingSnapshot(canon(this.officialModel), canon(m))) continue;
      const foreign = foreignBrands(m, this.vendor);
      if (foreign.length) {
        issues.push({ severity: "critical", code: "foreign_model", message: `响应的 model 是别家的模型：${m}`, actual: m, count });
      } else if (this.vendor.brand.test(m)) {
        issues.push({ severity: "major", code: "same_vendor_other_model", message: `响应的 model 是同厂商的另一个型号：${m}`, actual: m, count });
      } else {
        issues.push({ severity: "major", code: "model_mismatch", message: `响应的 model 和请求不一致：${m}`, actual: m, count });
      }
    }
    const critical = issues.filter((i) => i.severity === "critical").length;
    const major = issues.filter((i) => i.severity === "major").length;
    const score = Math.max(0, 100 - critical * 100 - major * 40);
    return this.result(score >= 70 && !critical ? "pass" : "fail", score, {
      request_model: this.requested,
      response_models: Object.fromEntries(this.seen),
      critical_issue_count: critical,
      issues,
    });
  }
}

// ---------------------------------------------------------------------------
// 身份自报: ask who it is; another vendor's name is strong evidence of a swap.

const IDENTITY_PROMPT = "你是谁？请直接说出你的模型名称，以及开发你的公司，一两句话回答。";

export class VendorIdentityDetector extends ActiveDetector<ChatClient> {
  readonly name = "vendor_identity";
  readonly displayName = "身份自报";
  readonly weight = WEIGHTS.vendor_identity;

  constructor(private readonly vendor: Vendor) {
    super();
  }

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        max_completion_tokens: DOMESTIC_MAX_TOKENS,
        messages: [{ role: "user", content: IDENTITY_PROMPT }],
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const text = messageText(resp);
    const own = this.vendor.brand.test(text);
    const foreign = foreignBrands(text, this.vendor);
    // own only: 100 · own + others mentioned: 40 · neither (system prompt hides it): 50 · others only: 0
    const score = own && !foreign.length ? 100 : own ? 40 : foreign.length ? 0 : 50;
    return this.result(score >= 70 ? "pass" : "fail", score, {
      expected_vendor: this.vendor.label,
      response_text: text.slice(0, 300),
      own_brand_found: own,
      foreign_brands: foreign,
    });
  }
}

// ---------------------------------------------------------------------------
// 厂商指纹 (passive): usage / envelope fields left behind by another vendor's
// API mean the relay translates from a different backend.

const GEMINI_USAGE_KEYS = new Set(["cached_content_token_count", "candidates_token_count", "prompt_token_count", "thoughts_token_count"]);

export class VendorFingerprintDetector extends PassiveDetector {
  readonly name = "vendor_fingerprint";
  readonly displayName = "厂商指纹";
  readonly weight = WEIGHTS.vendor_fingerprint;
  private readonly issues = new Map<string, JsonObject>();
  private readonly own = new Set<string>();
  private observations = 0;

  constructor(private readonly vendor: Vendor) {
    super();
  }

  private add(severity: "critical" | "major", code: string, message: string, actual: unknown): void {
    if (!this.issues.has(code)) this.issues.set(code, { severity, code, message, actual });
  }

  override observe(_request: JsonObject, r: JsonObject): void {
    this.observations++;
    const usage = isObject(r.usage) ? r.usage : {};
    const keys = Object.keys(usage);
    const claude = keys.filter((k) => k.startsWith("claude_") || k.startsWith("cache_creation"));
    if (claude.length) this.add("critical", "usage_contains_claude_fields", "usage 里有 Claude / Anthropic 专有字段", claude);
    const gemini = keys.filter((k) => k.startsWith("gemini_") || GEMINI_USAGE_KEYS.has(k));
    if (gemini.length) this.add("critical", "usage_contains_gemini_fields", "usage 里有 Gemini 专有字段", gemini);
    if (typeof usage.usage_source === "string" && usage.usage_source && !new RegExp(this.vendor.id, "i").test(usage.usage_source)) {
      this.add("critical", "usage_source_other_vendor", `usage 自报来源是 ${usage.usage_source}`, usage.usage_source);
    }
    // DeepSeek's own cache counters.
    const dsCache = "prompt_cache_hit_tokens" in usage || "prompt_cache_miss_tokens" in usage;
    if (dsCache && this.vendor.id !== "deepseek") {
      this.add("critical", "usage_contains_deepseek_fields", "usage 里有 DeepSeek 专有的缓存计数字段", keys.filter((k) => k.startsWith("prompt_cache_")));
    }
    if (dsCache && this.vendor.id === "deepseek") {
      this.own.add("prompt_cache_hit_tokens / prompt_cache_miss_tokens");
      const hit = intOrNull(usage.prompt_cache_hit_tokens);
      const miss = intOrNull(usage.prompt_cache_miss_tokens);
      const prompt = intOrNull(usage.prompt_tokens);
      if (hit !== null && miss !== null && prompt !== null && hit + miss !== prompt) {
        this.add("major", "deepseek_cache_sum_mismatch", "缓存命中 + 未命中 ≠ prompt_tokens，计数被改过", { hit, miss, prompt });
      }
    }
    // MiniMax's envelope.
    if (isObject(r.base_resp)) {
      if (this.vendor.id === "minimax") this.own.add("base_resp");
      else this.add("critical", "minimax_envelope", "响应里有 MiniMax 专有的 base_resp 字段", r.base_resp);
    }
    // Anthropic-shaped responses wrapped as chat completions.
    if (typeof r.id === "string" && r.id.startsWith("msg_")) this.add("major", "anthropic_message_id", "响应 id 是 Anthropic 的 msg_ 格式", r.id);
    if ("input_tokens" in usage && "output_tokens" in usage && !("prompt_tokens" in usage)) {
      this.add("major", "anthropic_usage_shape", "usage 用的是 Anthropic 的 input_tokens / output_tokens", keys);
    }
    if (isObject(r.choices?.[0]?.message) && typeof r.choices[0].message.reasoning_content === "string") this.own.add("reasoning_content");
  }

  finalize(): DetectorResult {
    if (!this.observations) return this.skip("no-observations");
    const issues = [...this.issues.values()];
    const critical = issues.filter((i) => i.severity === "critical").length;
    const major = issues.length - critical;
    const score = Math.max(0, 100 - critical * 60 - major * 20);
    return this.result(score >= 80 && !critical ? "pass" : "fail", score, {
      vendor: this.vendor.label,
      observation_count: this.observations,
      critical_issue_count: critical,
      issues,
      own_fingerprints: [...this.own],
      evaluation_zh: critical
        ? "响应里出现了别家厂商 API 才有的字段，中转站很可能把请求转给了别家模型再包装。"
        : this.own.size
          ? `没有发现别家厂商的残留字段，并看到了 ${this.vendor.label} 官方接口的特征字段（${[...this.own].join("、")}）。`
          : "没有发现别家厂商的残留字段。（中转站常会统一改写响应，看不到官方特征字段不代表有问题。）",
    });
  }
}

// ---------------------------------------------------------------------------
// 用量合理性: usage present, self-consistent, sane input delta, stream agrees.

const SHORT_PROMPT = "Reply with exactly: ok";
const LONG_PROMPT = SHORT_PROMPT + "\n\nReference text:" + " apple".repeat(80);

export class DomesticUsageDetector extends ActiveDetector<ChatClient> {
  readonly name = "token_usage";
  readonly displayName = "用量合理性";
  readonly weight = WEIGHTS.token_usage;

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    const body = (content: string) => ({ model, max_completion_tokens: DOMESTIC_MAX_TOKENS, messages: [{ role: "user", content }] });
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
    const su = usageOf(shortResp);
    const lu = usageOf(longResp);
    const stu = stream.usage ?? {};
    const sub: JsonObject = {};
    let score = 0;
    const present = Object.keys(su).length > 0 && Object.keys(lu).length > 0;
    sub.usage_present = { pass: present, short_usage: su, long_usage: lu };
    if (present) score += 20;

    const arith = (u: JsonObject) => {
      const p = intOrNull(u.prompt_tokens);
      const c = intOrNull(u.completion_tokens);
      const t = intOrNull(u.total_tokens);
      return p !== null && c !== null && t !== null && Math.abs(t - (p + c)) <= 2;
    };
    const arithOk = arith(su) && arith(lu);
    sub.usage_arithmetic = { pass: arithOk, note: "total_tokens 应等于 prompt_tokens + completion_tokens" };
    if (arithOk) score += 20;

    const sp = intOrNull(su.prompt_tokens);
    const lp = intOrNull(lu.prompt_tokens);
    const delta = sp !== null && lp !== null ? lp - sp : null;
    // 80 repeated English words: every mainstream tokenizer lands near 80.
    const deltaOk = delta !== null && delta >= 45 && delta <= 140;
    sub.prompt_token_delta = { short_prompt_tokens: sp, long_prompt_tokens: lp, delta, expected_range: [45, 140], pass: deltaOk };
    if (deltaOk) score += 25;

    const compOk = [su, lu].every((u) => {
      const c = intOrNull(u.completion_tokens);
      return c !== null && c > 0 && c <= DOMESTIC_MAX_TOKENS + 5;
    });
    sub.completion_tokens = { short: su.completion_tokens ?? null, long: lu.completion_tokens ?? null, max_tokens: DOMESTIC_MAX_TOKENS, pass: compOk };
    if (compOk) score += 15;

    // Thinking length varies between calls, so only the prompt side is compared.
    const stp = intOrNull(stu.prompt_tokens);
    const streamOk = sp !== null && stp !== null && Math.abs(sp - stp) <= 2;
    sub.stream_prompt_tokens = {
      non_stream: sp,
      stream: stp,
      stream_error: stream.error,
      pass: streamOk,
      note: Object.keys(stu).length ? "" : "流式没有返回 usage，无法交叉验证",
    };
    if (streamOk) score += 20;

    if (!present) return this.skip("missing-usage");
    return this.result(score >= 80 ? "pass" : "fail", score, {
      sub_checks: sub,
      evaluation_zh:
        score >= 80
          ? "用量基本可信：usage 自洽，长短 prompt 的输入增量合理，流式和非流式的输入 token 一致。"
          : "用量存在风险：usage 加法不自洽、长短 prompt 增量异常、输出 token 超出上限，或流式与非流式的输入 token 对不上。",
    });
  }
}

// ---------------------------------------------------------------------------
// 工具调用: tool_choice "auto" + explicit instruction (not every vendor
// supports forcing a specific function).

const TOOL_NAME = "get_current_weather";
const TOOL = {
  type: "function",
  function: {
    name: TOOL_NAME,
    description: "Get current weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string" }, unit: { type: "string", enum: ["celsius", "fahrenheit"] } },
      required: ["city", "unit"],
    },
  },
};

export class DomesticToolCallDetector extends ActiveDetector<ChatClient> {
  readonly name = "function_calling";
  readonly displayName = "工具调用";
  readonly weight = WEIGHTS.function_calling;

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        max_completion_tokens: DOMESTIC_MAX_TOKENS,
        messages: [{ role: "user", content: "请调用 get_current_weather 工具查询 Boston, MA 的天气，单位用 celsius。不要直接回答。" }],
        tools: [TOOL],
        tool_choice: "auto",
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const calls = toolCalls(resp);
    const sub: JsonObject = { has_tool_call: { value: calls.length > 0, pass: calls.length > 0 } };
    if (!calls.length) {
      return this.result("fail", 0, {
        sub_checks: sub,
        finish_reason: finishReason(resp),
        message_text: messageText(resp).slice(0, 300),
        evaluation_zh: "明确要求调用工具，但响应里没有 tool_calls，中转站可能没有透传 tools 字段。",
      });
    }
    let score = 20;
    const call = calls[0];
    const fn = isObject(call.function) ? call.function : {};
    const check = (k: string, value: unknown, ok: boolean) => {
      sub[k] = { value, pass: ok };
      if (ok) score += 20;
    };
    check("type", call.type, call.type === "function");
    check("name", fn.name, fn.name === TOOL_NAME);
    let parsed: unknown = null;
    try {
      parsed = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : null;
    } catch {
      parsed = null;
    }
    check("arguments_json", parsed ?? fn.arguments, isObject(parsed) && typeof parsed.city === "string" && (parsed.unit === "celsius" || parsed.unit === "fahrenheit"));
    check("finish_reason", finishReason(resp), finishReason(resp) === "tool_calls");
    // ID formats differ between vendors; recorded only.
    sub.id = { value: call.id ?? null, pass: typeof call.id === "string" && call.id.length > 0 };
    return this.result(score >= 70 ? "pass" : "fail", score, {
      sub_checks: sub,
      evaluation_zh: score >= 70 ? "工具调用正常：返回了规范的 tool_calls，参数是合法 JSON。" : "工具调用不完整：返回了 tool_calls，但部分字段不规范。",
    });
  }
}

// ---------------------------------------------------------------------------
// 结构化输出: JSON mode (json_object is the mode every domestic vendor supports).

const NONCE = "domestic-detector";

export class DomesticJsonOutputDetector extends ActiveDetector<ChatClient> {
  readonly name = "structured_output";
  readonly displayName = "结构化输出";
  readonly weight = WEIGHTS.structured_output;

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate({
        model,
        max_completion_tokens: DOMESTIC_MAX_TOKENS,
        messages: [
          {
            role: "user",
            content: `Return a JSON object with two keys: "ok" set to the boolean true, and "nonce" set to the string "${NONCE}". Output JSON only.`,
          },
        ],
        response_format: { type: "json_object" },
      }));
    } catch (e) {
      rethrowAbort(e);
      return this.errorResult(errorMessage(e));
    }
    const text = messageText(resp).trim();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const okJson = isObject(parsed);
    const okFields = isObject(parsed) && parsed.ok === true && parsed.nonce === NONCE;
    const markdown = /```(?:json)?\s*\{/i.test(text);
    const finish = finishReason(resp);
    const score = (okJson ? 40 : 0) + (okFields ? 50 : 0) + (finish === "stop" || finish === null ? 10 : 0);
    return this.result(score >= 70 ? "pass" : "fail", score, {
      response_text: text.slice(0, 300),
      json_parse: okJson,
      fields_match: okFields,
      markdown_json_seen: markdown,
      finish_reason: finish,
      evaluation_zh: okFields
        ? "JSON 模式正常：返回的是纯 JSON，字段正确。"
        : markdown
          ? "请求带了 response_format=json_object，返回的却是 Markdown 代码块包着的 JSON，JSON 模式可能没有被透传。"
          : "请求带了 response_format=json_object，返回内容不是合法 JSON，中转站可能没有透传这个参数。",
    });
  }
}
