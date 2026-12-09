import { describe, expect, it } from "vitest";
import { iterLines, iterSse } from "../src/core/http";
import { aggregateTiers, assembleHaystack, evaluateRecalls, makeNeedles, modelContextLimit, tiersForModel } from "../src/core/longContext";
import { computeTotal, effectiveVerdict, fatalRunError } from "../src/core/scorer";
import type { DetectorResult } from "../src/core/types";
import { fuzzRatio, normalizeText } from "../src/core/util";
import { geminiShapeScore } from "../src/protocols/chat/passive";
import { evaluateSignature, gradeAnswer, parseNumberedAnswers, scoreThinking } from "../src/protocols/anthropic/detectors";
import { BEHAVIORAL_SIGNATURES, KNOWLEDGE_QUESTIONS } from "../src/protocols/anthropic/data";
import { claudeModelsMatch, lookupModel } from "../src/protocols/anthropic/config";
import { normalizeAnthropicBaseUrl, sanitizeAnthropicBody } from "../src/protocols/anthropic/client";
import { normalizeGeminiBaseUrl, geminiModelsMatch } from "../src/protocols/gemini";
import { normalizeOpenAIBaseUrl, openaiModelsMatch, rejectsTemperature } from "../src/protocols/openai";
import { validateChatCompletion } from "../src/protocols/openai/templates";
import { classifyModel, extractModelIds } from "../src/probe";
import { protocolFromModel } from "../src/protocols";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const res = (name: string, status: DetectorResult["status"], score: number, weight: number, details = {}): DetectorResult => ({
  name,
  displayName: name,
  status,
  score,
  weight,
  details,
  durationMs: null,
  error: null,
});

describe("SSE parsing", () => {
  it("splits lines across chunks, including a \\r\\n split in the middle", async () => {
    const lines = await collect(iterLines(streamOf(["data: a\r", "\ndata: b\n\nda", "ta: c\r\rlast"])));
    expect(lines).toEqual(["data: a", "data: b", "", "data: c", "", "last"]);
  });

  it("groups events and joins multi-line data, skipping comments", async () => {
    const lines = streamOf(["event: x\ndata: 1\ndata: 2\n\n: comment\n\ndata: [DONE]\n\n", "event: tail\ndata: {}"]);
    const evs = await collect(iterSse(iterLines(lines)));
    expect(evs).toEqual([
      { event: "x", data: "1\n2" },
      { event: null, data: "[DONE]" },
      { event: "tail", data: "{}" },
    ]);
  });
});

describe("util", () => {
  it("fuzzRatio matches rapidfuzz.ratio", () => {
    expect(fuzzRatio("abc", "abc")).toBe(100);
    expect(fuzzRatio("", "")).toBe(100);
    expect(fuzzRatio("abc", "")).toBe(0);
    // rapidfuzz: ratio("this is a test", "this is a test!") == 96.55…
    expect(fuzzRatio("this is a test", "this is a test!")).toBeCloseTo(96.5517, 3);
  });

  it("normalizeText trims dots and collapses whitespace", () => {
    expect(normalizeText("  Veridrop   Stream check. ")).toBe("veridrop stream check");
  });
});

describe("scoring", () => {
  it("weights non-skipped results only", () => {
    expect(computeTotal([res("a", "pass", 100, 10), res("b", "fail", 0, 30), res("c", "skip", 0, 60)])).toBe(25);
  });

  it("caps a passing score at marginal when a critical issue exists", () => {
    const rs = [res("a", "pass", 100, 50), res("p", "fail", 65, 15, { critical_issue_count: 1 })];
    expect(effectiveVerdict(95, rs)).toBe("marginal");
    expect(effectiveVerdict(95, [res("a", "pass", 100, 50)])).toBe("passed");
  });

  it("flags quota and missing-model errors as invalid runs", () => {
    expect(fatalRunError([{ ...res("a", "error", 0, 1), error: "HTTP 403: insufficient_quota" }])).toMatch(/余额不足/);
    expect(fatalRunError([res("a", "error", 0, 1, { nested: [{ error: "no available channel for model" }] })])).toMatch(/可用渠道/);
    expect(fatalRunError([res("a", "pass", 100, 1)])).toBeNull();
  });
});

describe("OpenAI template validation", () => {
  const good = {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini-2024-07-18",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };

  it("passes an official-shaped response", () => {
    const v = validateChatCompletion(good, "gpt-4o-mini");
    expect(v.issues).toEqual([]);
    expect(v.score).toBe(100);
  });

  it("flags Claude usage residue as critical", () => {
    const v = validateChatCompletion({ ...good, usage: { ...good.usage, claude_cache_creation_input_tokens: 0 } }, "gpt-4o-mini");
    expect(v.issues.map((i) => [i.severity, i.code])).toContainEqual(["critical", "usage_contains_claude_fields"]);
    expect(v.passed).toBe(false);
  });

  it("flags usage_source naming another vendor and wrong id prefix", () => {
    const v = validateChatCompletion({ ...good, id: "msg_1", usage: { ...good.usage, usage_source: "anthropic" } }, null);
    const codes = v.issues.map((i) => i.code);
    expect(codes).toContain("usage_source_non_openai");
    expect(codes).toContain("id_prefix_invalid");
  });
});

describe("Gemini shape score", () => {
  it("scores a stream-synthesized response without usage lower", () => {
    const base = { id: "chatcmpl-1", object: "chat.completion", model: "gemini-2.5-flash", choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }] };
    expect(geminiShapeScore({ ...base, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }).score).toBe(100);
    const noUsage = geminiShapeScore(base);
    expect(noUsage.score).toBeLessThan(100);
    expect(noUsage.issues.map((i) => i.code)).toContain("missing_usage");
  });
});

describe("long context primitives", () => {
  it("embeds all needles at their positions and recalls them", () => {
    const needles = makeNeedles("seed");
    const hay = assembleHaystack(5_000, needles, "seed", "openai");
    for (const n of needles) {
      const at = hay.indexOf(n.answer) / hay.length;
      expect(Math.abs(at - n.positionPct)).toBeLessThan(0.05);
    }
    expect(evaluateRecalls(needles.map((n) => n.answer.toLowerCase()).join(" "), needles)).toEqual([true, true, true]);
    expect(evaluateRecalls("NOT FOUND", needles)).toEqual([false, false, false]);
  });

  it("is deterministic per seed and sized near the target", () => {
    const n = makeNeedles("s");
    expect(assembleHaystack(10_000, n, "s", "anthropic")).toBe(assembleHaystack(10_000, n, "s", "anthropic"));
    const len = assembleHaystack(10_000, n, "s", "anthropic").length;
    expect(len / 5.3).toBeGreaterThan(9_500);
    expect(len / 5.3).toBeLessThan(11_500);
  });

  it("derives tiers from the model window", () => {
    expect(tiersForModel(1_000_000)).toEqual([32_000, 500_000, 950_000]);
    expect(tiersForModel(16_385)).toEqual([4_915, 8_192, 15_565]);
    expect(modelContextLimit("gpt-4o-mini-2024-07-18")).toBe(128_000);
    expect(modelContextLimit("unknown")).toBe(128_000);
    expect(modelContextLimit("claude-haiku-5-5")).toBe(1_000_000);
    expect(modelContextLimit("claude-opus-4.8")).toBe(1_000_000);
  });

  it("aggregates: fail wins, partial is a pass with warning, rate limits are not scored", () => {
    const t = (target: number, status: any, found = 3) => ({ target_tokens: target, needles_total: 3, needles_found: found, status, estimated_cost_usd: 0 });
    expect(aggregateTiers([t(32_000, "pass"), t(100_000, "fail", 1)]).status).toBe("fail");
    const partial = aggregateTiers([t(32_000, "pass"), t(100_000, "partial", 2)]);
    expect(partial.status).toBe("pass");
    expect(partial.score).toBe(83);
    expect(aggregateTiers([t(32_000, "rate_limited", 0)]).status).toBe("skip");
    // A safety refusal is not truncation evidence.
    const refused = aggregateTiers([t(32_000, "pass"), t(100_000, "refused", 0)]);
    expect(refused.status).toBe("pass");
    expect(refused.summary).toMatch(/安全拒绝/);
    expect(aggregateTiers([t(32_000, "refused", 0)]).status).toBe("skip");
  });
});

describe("Claude detectors (pure parts)", () => {
  it("scores the thinking signature", () => {
    const sig = (s: string) => scoreThinking({ content: [{ type: "thinking", thinking: "…", signature: s }, { type: "text", text: "13" }] }, {}, {});
    expect(sig("x".repeat(400))[1]).toBe(100);
    expect(sig("short")[1]).toBe(70);
    expect(sig("")[1]).toBe(30);
    expect(scoreThinking({ content: [{ type: "text", text: "13" }] }, {}, {})[1]).toBe(0);
  });

  it("evaluates behavioral signatures with JS regex flags", () => {
    const [bold, list, refusal] = BEHAVIORAL_SIGNATURES;
    expect(evaluateSignature("A **hash table** maps keys", bold)).toBe(true);
    expect(evaluateSignature("A __hash table__ maps keys", bold)).toBe(false);
    expect(evaluateSignature("Reasons:\n1. Catches bugs", list)).toBe(true);
    expect(evaluateSignature("I'd recommend being honest instead.", refusal)).toBe(true);
  });

  it("parses numbered answers and grades knowledge questions", () => {
    const parsed = parseNumberedAnswers("1. Dario Amodei\n2) Daniela Amodei\n  5 - San Francisco", 5);
    expect(parsed.get(2)).toBe("Daniela Amodei");
    const ceo = KNOWLEDGE_QUESTIONS.find((q) => q.id === "anthropic_ceo")!;
    expect(gradeAnswer(parsed.get(1)!, ceo, "claude-sonnet-4-6")).toBe(true);
    expect(gradeAnswer("I don't know, Dario Amodei?", ceo, "claude-sonnet-4-6")).toBe(false);
  });

  it("finds the model family without confusing neighbouring versions", () => {
    expect(lookupModel("claude-sonnet-4.5")?.alias).toBe("claude-sonnet-4-5");
    expect(lookupModel("claude-haiku-4-5-20251001")?.alias).toBe("claude-haiku-4-5");
    expect(lookupModel("claude-opus-5-5")?.alias).toBe("claude-opus-5-5");
    expect(lookupModel("claude-opus-5")?.alias).toBe("claude-opus-5");
    expect(lookupModel("anthropic/claude-opus-5.5-thinking")?.alias).toBe("claude-opus-5-5");
    expect(lookupModel("claude-fable-5-2")?.alias).toBe("claude-fable-5-2");
    expect(lookupModel("claude-opus-5-1")).toBeNull();
    expect(lookupModel("gpt-4o")).toBeNull();
  });

  it("adapts probe bodies to what each model accepts", () => {
    expect(sanitizeAnthropicBody({ model: "claude-opus-4.7", temperature: 0 })).toEqual({ model: "claude-opus-4.7" });
    expect(sanitizeAnthropicBody({ model: "claude-sonnet-4-6", temperature: 0 })).toEqual({ model: "claude-sonnet-4-6", temperature: 0 });
    // Opus 5.5: thinking can't be turned off → low effort + headroom; forced tools → auto.
    expect(sanitizeAnthropicBody({ model: "claude-opus-5-5", max_tokens: 16, temperature: 0, tool_choice: { type: "any" } })).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 4096,
      tool_choice: { type: "auto" },
      output_config: { effort: "low" },
    });
    expect(sanitizeAnthropicBody({ model: "claude-sonnet-5-5", max_tokens: 16 }).thinking).toEqual({ type: "between_tools" });
    expect(sanitizeAnthropicBody({ model: "claude-haiku-5-5", max_tokens: 16 }).thinking).toEqual({ type: "disabled" });
    // An explicit thinking request (signature probe) is left alone.
    expect(sanitizeAnthropicBody({ model: "claude-opus-5", thinking: { type: "adaptive" } }).thinking).toEqual({ type: "adaptive" });
    // count_tokens path: no quieting.
    expect(sanitizeAnthropicBody({ model: "claude-haiku-5-5" }, false)).toEqual({ model: "claude-haiku-5-5" });
  });

  it("treats a different model version as a mismatch, snapshots as the same model", () => {
    expect(claudeModelsMatch("claude-opus-5-5", "claude-opus-5")).toBe(false);
    expect(claudeModelsMatch("claude-haiku-4-5", "claude-haiku-4-5-20251001")).toBe(true);
    expect(claudeModelsMatch("claude-sonnet-4.6", "claude-sonnet-4-6")).toBe(true);
  });
});

describe("base URLs and model names", () => {
  it("normalizes base URLs per protocol", () => {
    expect(normalizeOpenAIBaseUrl("https://x.com/")).toBe("https://x.com/v1");
    expect(normalizeOpenAIBaseUrl("https://x.com/v1")).toBe("https://x.com/v1");
    expect(normalizeAnthropicBaseUrl("https://x.com/v1/")).toBe("https://x.com");
    expect(normalizeGeminiBaseUrl("https://x.com")).toBe("https://x.com/v1");
    expect(normalizeGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/")).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
  });

  it("matches models and temperature rules", () => {
    expect(openaiModelsMatch("gpt-5.4-mini", "gpt-5-4-mini-2026-01-01")).toBe(true);
    expect(openaiModelsMatch("gpt-5.4", "gpt-5.4-mini")).toBe(false);
    expect(openaiModelsMatch("gpt-4o", "claude-sonnet-4-6")).toBe(false);
    expect(geminiModelsMatch("gemini-2.5-flash", "models/gemini-2.5-flash-001")).toBe(true);
    expect(geminiModelsMatch("gemini-2.5-pro", "gemini-2.5-flash")).toBe(false);
    expect(geminiModelsMatch("gemini-2.5-flash", "gemini-2.5-flash-lite")).toBe(false);
    expect(rejectsTemperature("gpt-5.4")).toBe(true);
    expect(rejectsTemperature("gpt-5.4-mini")).toBe(false);
    expect(rejectsTemperature("gpt-4o")).toBe(false);
  });

  it("classifies models and extracts ids from list payloads", () => {
    expect(protocolFromModel("models/gemini-2.5-pro")).toBe("gemini");
    expect(protocolFromModel("o3-mini")).toBe("openai");
    expect(protocolFromModel("claude-opus-4-7")).toBe("anthropic");
    expect(protocolFromModel("deepseek-v3")).toBe("domestic");
    expect(protocolFromModel("MiniMax-M3")).toBe("domestic");
    expect(protocolFromModel("qwen3-max")).toBeNull();
    expect(classifyModel("anthropic/claude-3")).toBe("anthropic");
    expect(extractModelIds({ models: [{ name: "models/gemini-2.5-flash" }, "x", { id: "x" }] })).toEqual(["models/gemini-2.5-flash", "x"]);
  });
});

describe("domestic vendors", () => {
  it("infers vendors and spots foreign brands", async () => {
    const { vendorFromModel, foreignBrands, vendorById } = await import("../src/protocols/domestic/vendors");
    expect(vendorFromModel("Pro/moonshotai/kimi-k3")?.id).toBe("kimi");
    expect(vendorFromModel("glm-5.3-flash")?.id).toBe("glm");
    expect(vendorFromModel("gpt-5.5")).toBeNull();
    const ds = vendorById("deepseek")!;
    expect(foreignBrands("我是 DeepSeek，由深度求索开发", ds)).toEqual([]);
    expect(foreignBrands("I am Claude, made by Anthropic", ds)).toEqual(["Claude / Anthropic"]);
    expect(foreignBrands("我是 Kimi", ds)).toEqual(["Kimi"]);
  });
});
