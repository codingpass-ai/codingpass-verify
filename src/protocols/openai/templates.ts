// OpenAI Chat Completions wire-shape validation. Ported from Veridrop
// protocols/openai/protocol_templates.py (AGPL-3.0), chat-completions part.
//
// Structural only: catches Claude-style payloads, missing usage, wrong IDs,
// malformed tool calls and adapter residue (usage fields from another vendor).

import type { Json, JsonObject } from "../../core/types";
import { isInt, isObject, sameModelAllowingSnapshot, typeName } from "../../core/util";

export type Severity = "critical" | "major" | "minor";

export interface ProtocolIssue {
  severity: Severity;
  code: string;
  path: string;
  message: string;
  expected: Json;
  actual: Json;
}

export interface TemplateValidation {
  score: number;
  passed: boolean;
  issues: ProtocolIssue[];
  fingerprints: JsonObject;
}

const REQUIRED_TOP_LEVEL = ["id", "object", "created", "model", "choices", "usage"];
const USAGE_REQUIRED = ["prompt_tokens", "completion_tokens", "total_tokens"];
const ALLOWED_FINISH = new Set<Json>(["stop", "length", "tool_calls", "content_filter", "function_call", null]);

export function validateChatCompletion(payload: Json, requestModel: string | null): TemplateValidation {
  const issues: ProtocolIssue[] = [];
  const add = (severity: Severity, code: string, path: string, message: string, expected: Json = null, actual: Json = null) =>
    issues.push({ severity, code, path, message, expected, actual });

  if (!isObject(payload)) {
    add("critical", "payload_not_object", "$", "响应不是 JSON 对象", "object", typeName(payload));
    return { score: score(issues), passed: false, issues, fingerprints: {} };
  }
  for (const key of REQUIRED_TOP_LEVEL) {
    if (!(key in payload)) add("critical", "top_level_missing", `$.${key}`, `缺少必需的顶层字段 ${key}`, "present", null);
  }
  checkId(payload.id, "chatcmpl-", "$.id", add);
  if (payload.object !== "chat.completion") {
    add("critical", "object_invalid", "$.object", "object 字段与 Chat Completions 规范不符", "chat.completion", payload.object ?? null);
  }
  checkNonnegInt(payload.created, "$.created", add);

  const model = payload.model;
  if (typeof model !== "string" || !model) {
    add("critical", "model_missing_or_not_string", "$.model", "model 必须是非空字符串", "string", model ?? null);
  } else if (requestModel && !sameModelAllowingSnapshot(requestModel.replace(/[._]/g, "-").toLowerCase(), model.replace(/[._]/g, "-").toLowerCase())) {
    add("major", "model_mismatch", "$.model", "响应里的 model 与请求的模型不一致", requestModel, model);
  }

  checkUsage(payload.usage, add);

  const fp = payload.system_fingerprint;
  if (fp !== undefined && fp !== null && !(typeof fp === "string" && fp.startsWith("fp_"))) {
    add("minor", "system_fingerprint_invalid", "$.system_fingerprint", "system_fingerprint 存在时应以 fp_ 开头", "fp_* or null", fp);
  }

  const choices = payload.choices;
  if (!Array.isArray(choices) || !choices.length) {
    add("critical", "choices_missing_or_empty", "$.choices", "choices 必须是非空数组", "non-empty array", typeName(choices));
  } else {
    choices.forEach((c, i) => checkChoice(c, i, add));
  }
  const s = score(issues);
  return {
    score: s,
    passed: s >= 80 && !issues.some((i) => i.severity === "critical"),
    issues,
    fingerprints: fingerprints(payload),
  };
}

type Add = (severity: Severity, code: string, path: string, message: string, expected?: Json, actual?: Json) => void;

function checkId(value: Json, prefix: string, path: string, add: Add): void {
  if (!(typeof value === "string" && value.startsWith(prefix))) {
    add("critical", "id_prefix_invalid", path, `ID 应使用官方前缀 ${prefix}`, `${prefix}*`, value ?? null);
  }
}

function checkNonnegInt(value: Json, path: string, add: Add): void {
  if (!(isInt(value) && value >= 0)) add("major", "nonneg_int_invalid", path, "应为非负整数", "non-negative integer", value ?? null);
}

function checkUsage(usage: Json, add: Add): void {
  if (!isObject(usage)) {
    add("critical", "usage_missing_or_not_object", "$.usage", "usage 必须是包含 token 计数的对象", "object", typeName(usage));
    return;
  }
  for (const k of USAGE_REQUIRED) checkNonnegInt(usage[k], `$.usage.${k}`, add);
  const { prompt_tokens: p, completion_tokens: c, total_tokens: t } = usage;
  if (isInt(p) && isInt(c) && isInt(t) && t !== p + c) {
    add("minor", "usage_total_mismatch", "$.usage.total_tokens", "total_tokens 应等于 prompt_tokens + completion_tokens", p + c, t);
  }

  // Adapter fingerprints: fields from another vendor's usage object mean the
  // relay translates from a different backend and forgot to scrub the residue.
  const keys = Object.keys(usage);
  const claude = keys.filter((k) => k.startsWith("claude_")).sort();
  if (claude.length) {
    add("critical", "usage_contains_claude_fields", "$.usage", "OpenAI usage 里出现 Claude 专有字段 —— 中转站很可能是从 Anthropic 后端转换来的", "no claude_* usage fields", claude);
  }
  const geminiNames = new Set([
    "cached_content_token_count",
    "candidates_token_count",
    "prompt_token_count",
    "thoughts_token_count",
    "tool_use_prompt_token_count",
  ]);
  const gemini = keys.filter((k) => k.startsWith("gemini_") || geminiNames.has(k)).sort();
  if (gemini.length) {
    add("critical", "usage_contains_gemini_fields", "$.usage", "OpenAI usage 里出现 Gemini 专有字段 —— 中转站很可能是从 Google 后端转换来的", "no gemini_* / *_token_count usage fields", gemini);
  }
  const source = usage.usage_source;
  if (typeof source === "string" && source && source.toLowerCase() !== "openai") {
    add("critical", "usage_source_non_openai", "$.usage.usage_source", `usage 自报上游来源是 ${source} —— 中转站在冒充 OpenAI`, "no non-OpenAI source marker", source);
  }
  const mixed = keys.filter((k) => ["input_tokens", "output_tokens", "input_tokens_details"].includes(k)).sort();
  if (mixed.length) {
    add("minor", "usage_mixed_token_fields", "$.usage", "Chat Completions 的 usage 混入了 input/output_tokens 字段（适配层痕迹）", "prompt_tokens/completion_tokens/total_tokens", mixed);
  }
}

function checkChoice(choice: Json, index: number, add: Add): void {
  const path = `$.choices[${index}]`;
  if (!isObject(choice)) {
    add("critical", "choice_not_object", path, "choice 必须是对象", "object", typeName(choice));
    return;
  }
  checkNonnegInt(choice.index, `${path}.index`, add);
  const finish = choice.finish_reason ?? null;
  if (!ALLOWED_FINISH.has(finish)) {
    add("major", "finish_reason_invalid", `${path}.finish_reason`, "finish_reason 不是官方枚举值", [...ALLOWED_FINISH], finish);
  }
  const message = choice.message;
  if (!isObject(message)) {
    add("critical", "message_missing_or_not_object", `${path}.message`, "choice.message 必须是对象", "object", typeName(message));
    return;
  }
  if (message.role !== "assistant") {
    add("major", "message_role_invalid", `${path}.message.role`, "message.role 应为 assistant", "assistant", message.role ?? null);
  }
  const content = message.content;
  if (content !== undefined && content !== null && typeof content !== "string" && !Array.isArray(content)) {
    add("major", "message_content_invalid", `${path}.message.content`, "message.content 必须是字符串、数组或 null", "string | array | null", typeName(content));
  }
  const refusal = message.refusal;
  if (refusal !== undefined && refusal !== null && typeof refusal !== "string") {
    add("minor", "message_refusal_invalid", `${path}.message.refusal`, "message.refusal 存在时必须是字符串", "string", refusal);
  }
  const calls = message.tool_calls;
  if (calls !== undefined && calls !== null) {
    if (!Array.isArray(calls)) {
      add("critical", "tool_calls_not_array", `${path}.message.tool_calls`, "message.tool_calls 必须是数组", "array", typeName(calls));
    } else {
      calls.forEach((tc, j) => checkToolCall(tc, `${path}.message.tool_calls[${j}]`, add));
      if (finish !== "tool_calls" && finish !== null) {
        add("minor", "tool_calls_finish_reason_mismatch", `${path}.finish_reason`, "返回 tool_calls 时 finish_reason 应为 tool_calls", "tool_calls", finish);
      }
    }
  }
}

function checkToolCall(tc: Json, path: string, add: Add): void {
  if (!isObject(tc)) {
    add("critical", "tool_call_not_object", path, "tool call 必须是对象", "object", typeName(tc));
    return;
  }
  checkId(tc.id, "call_", `${path}.id`, add);
  if (tc.type !== "function") add("major", "tool_call_type_invalid", `${path}.type`, "tool call 的 type 应为 function", "function", tc.type ?? null);
  const fn = tc.function;
  if (!isObject(fn)) {
    add("critical", "tool_call_function_missing", `${path}.function`, "tool call 必须包含 function 对象", "object", typeName(fn));
    return;
  }
  if (typeof fn.name !== "string" || !fn.name) {
    add("major", "tool_call_function_name_invalid", `${path}.function.name`, "function.name 必须是非空字符串", "non-empty string", fn.name ?? null);
  }
  if (typeof fn.arguments !== "string") {
    add("major", "tool_call_arguments_not_string", `${path}.function.arguments`, "function.arguments 必须是 JSON 字符串", "JSON object string", typeName(fn.arguments));
    return;
  }
  let parsed: Json;
  try {
    parsed = JSON.parse(fn.arguments);
  } catch (e) {
    add("major", "json_arguments_invalid", `${path}.function.arguments`, "arguments 不是合法 JSON", "valid JSON object string", e instanceof Error ? e.message : String(e));
    return;
  }
  if (!isObject(parsed)) {
    add("major", "json_arguments_not_object", `${path}.function.arguments`, "arguments 应为 JSON 对象", "JSON object", typeName(parsed));
  }
}

function score(issues: ProtocolIssue[]): number {
  let penalty = 0;
  for (const i of issues) penalty += i.severity === "critical" ? 35 : i.severity === "major" ? 15 : 5;
  return Math.max(0, 100 - penalty);
}

function prefix(value: Json): string {
  if (typeof value !== "string") return "";
  for (const p of ["chatcmpl-", "resp_", "msg_", "call_"]) if (value.startsWith(p)) return p;
  if (value.includes("_")) return value.split("_", 1)[0] + "_";
  if (value.includes("-")) return value.split("-", 1)[0] + "-";
  return value.slice(0, 12);
}

function fingerprints(payload: JsonObject): JsonObject {
  const usage = isObject(payload.usage) ? payload.usage : {};
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const toolPrefixes: string[] = [];
  for (const c of choices) {
    if (!isObject(c) || !isObject(c.message)) continue;
    for (const tc of Array.isArray(c.message.tool_calls) ? c.message.tool_calls : []) {
      if (isObject(tc)) toolPrefixes.push(prefix(tc.id));
    }
  }
  return {
    id_prefix: prefix(payload.id),
    object: payload.object ?? null,
    model: payload.model ?? null,
    finish_reasons: choices.filter(isObject).map((c: JsonObject) => c.finish_reason ?? null),
    system_fingerprint_present: typeof payload.system_fingerprint === "string",
    tool_call_id_prefixes: toolPrefixes,
    usage_keys: Object.keys(usage).sort(),
  };
}
