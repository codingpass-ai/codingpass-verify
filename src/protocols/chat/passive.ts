// Passive protocol-shape detectors for Chat Completions relays.
// Ported from Veridrop protocols/openai/detectors/protocol.py and
// protocols/gemini/detectors/protocol.py (AGPL-3.0).

import { PassiveDetector } from "../../core/detector";
import type { DetectorResult, Json, JsonObject } from "../../core/types";
import { isInt, isObject, pyRepr } from "../../core/util";
import { validateChatCompletion } from "../openai/templates";

/** OpenAI: full wire-template validation, incl. vendor-residue fingerprints. */
export class OpenAIProtocolDetector extends PassiveDetector {
  readonly name = "protocol";
  readonly displayName = "协议规范性";
  readonly weight = 15;
  private readonly observations: Array<{ score: number; issues: JsonObject[]; fingerprints: JsonObject }> = [];

  override observe(request: JsonObject, response: JsonObject): void {
    const v = validateChatCompletion(response, String(request.model ?? ""));
    this.observations.push({ score: v.score, issues: v.issues as unknown as JsonObject[], fingerprints: v.fingerprints });
  }

  finalize(): DetectorResult {
    if (!this.observations.length) return this.skip("no-observations");
    const score = this.observations.reduce((a, o) => a + o.score, 0) / this.observations.length;
    const issues = this.observations.flatMap((o) => o.issues);
    const critical = issues.filter((i) => i.severity === "critical").length;
    const major = issues.filter((i) => i.severity === "major").length;
    return this.result(score >= 80 && critical === 0 ? "pass" : "fail", score, {
      observation_count: this.observations.length,
      critical_issue_count: critical,
      major_issue_count: major,
      issues: dedupeIssues(issues).slice(0, 30),
      fingerprints: this.observations.slice(0, 10).map((o) => o.fingerprints),
    });
  }
}

/** Same issue from many responses is shown once (with a count) in the report. */
function dedupeIssues(issues: JsonObject[]): JsonObject[] {
  const seen = new Map<string, JsonObject>();
  for (const i of issues) {
    const key = `${i.code}|${i.path}`;
    const prev = seen.get(key);
    if (prev) prev.occurrences = (prev.occurrences ?? 1) + 1;
    else seen.set(key, { ...i, occurrences: 1 });
  }
  return [...seen.values()];
}

const GEMINI_REQUIRED = ["id", "object", "model", "choices"];
const GEMINI_FINISH = new Set<Json>([null, "stop", "length", "tool_calls", "content_filter", "function_call"]);

/** Gemini (OpenAI-compat): lighter checklist score, 0–100 per response. */
export class GeminiProtocolDetector extends PassiveDetector {
  readonly name = "protocol";
  readonly displayName = "协议规范性";
  readonly weight = 15;
  private readonly observations: Array<{ score: number; issues: JsonObject[] }> = [];

  override observe(_request: JsonObject, response: JsonObject): void {
    this.observations.push(geminiShapeScore(response));
  }

  finalize(): DetectorResult {
    if (!this.observations.length) return this.skip("no-observations");
    const score = this.observations.reduce((a, o) => a + o.score, 0) / this.observations.length;
    const issues = this.observations.flatMap((o) => o.issues);
    const critical = issues.filter((i) => i.severity === "critical").length;
    const passed = score >= 80 && critical === 0;
    return this.result(passed ? "pass" : "fail", score, {
      observation_count: this.observations.length,
      critical_issue_count: critical,
      issues: dedupeIssues(issues).slice(0, 30),
      evaluation_zh: passed
        ? "Chat Completions 响应字段、id 前缀、finish_reason 等均符合 OpenAI 规范。"
        : "响应不完全符合 OpenAI Chat Completions 规范，中转站可能改写了部分字段。",
    });
  }
}

export function geminiShapeScore(response: JsonObject): { score: number; issues: JsonObject[] } {
  const issues: JsonObject[] = [];
  const add = (severity: string, code: string, message: string) => issues.push({ severity, code, message });
  let total = 0;
  let passed = 0;
  const check = (ok: boolean, onFail: () => void) => {
    total++;
    if (ok) passed++;
    else onFail();
  };

  for (const key of GEMINI_REQUIRED) {
    check(key in response, () => add("critical", `missing_${key}`, `响应缺少 ${key} 字段`));
  }
  const id = response.id;
  check(typeof id === "string" && id.startsWith("chatcmpl-"), () =>
    add("major", "bad_id_prefix", `response.id 应以 'chatcmpl-' 开头，实际为 ${pyRepr(id)}`),
  );
  check(response.object === "chat.completion", () =>
    add("major", "bad_object", `response.object 应为 'chat.completion'，实际为 ${pyRepr(response.object)}`),
  );
  const choices = response.choices;
  const first = Array.isArray(choices) && choices.length && isObject(choices[0]) ? (choices[0] as JsonObject) : null;
  check(first !== null, () => add("critical", "bad_choices", "choices 不是非空数组"));
  if (first) {
    const finish = first.finish_reason ?? null;
    check(GEMINI_FINISH.has(finish), () => add("major", "bad_finish_reason", `finish_reason ${pyRepr(finish)} 不在 OpenAI 允许的枚举里`));
    check(isObject(first.message) && first.message.role === "assistant", () =>
      add("major", "bad_message", "choices[0].message 缺失或 role 不是 assistant"),
    );
  } else {
    check(false, () => add("major", "bad_finish_reason", "缺少 finish_reason"));
    check(false, () => add("major", "bad_message", "缺少 message"));
  }
  const usage = response.usage;
  check(isObject(usage), () => add("major", "missing_usage", "响应缺少 usage 对象"));
  if (isObject(usage)) {
    for (const f of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
      check(isInt(usage[f]), () => add("minor", `bad_usage_${f}`, `usage.${f} 不是整数: ${pyRepr(usage[f])}`));
    }
  }
  return { score: total ? (passed / total) * 100 : 0, issues };
}
