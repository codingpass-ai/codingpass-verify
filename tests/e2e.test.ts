// Full detection runs against in-process fake relays.
import { afterEach, describe, expect, it, vi } from "vitest";
import { listModels, preflight } from "../src/probe";
import { assessDilution, runDetection, type RunInput } from "../src/run";
import { makeRelayFetch, type RelayOptions } from "./mockRelay";
import { setLang } from "../src/i18n";

// Assertions below match the Chinese labels; the UI itself defaults to English.
setLang("zh");

function install(opts: RelayOptions = {}) {
  const relay = makeRelayFetch(opts);
  vi.stubGlobal("fetch", relay.fetch);
  return relay;
}

afterEach(() => vi.unstubAllGlobals());

const input = (over: Partial<RunInput>): RunInput => ({
  protocol: "openai",
  baseUrl: "https://relay.test",
  apiKey: "sk-test-1234567890",
  model: "gpt-4o-mini",
  mode: "standard",
  longContext: "off",
  ...over,
});

const byName = (r: Awaited<ReturnType<typeof runDetection>>) => Object.fromEntries(r.results.map((x) => [x.name, x]));

describe("OpenAI", () => {
  it("genuine relay: every detector passes, no dilution", async () => {
    const relay = install();
    const report = await runDetection(input({}), undefined);
    const r = byName(report);
    for (const n of ["basic_request", "model_consistency", "function_calling", "structured_output", "protocol", "integrity", "token_billing"]) {
      expect(r[n].status, `${n}: ${JSON.stringify(r[n].details).slice(0, 300)}`).toBe("pass");
    }
    expect(r.long_context.status).toBe("skip");
    expect(report.verdict).toBe("passed");
    expect(assessDilution(report).level).toBe("clean");
    expect(relay.calls.every((c) => c.url.startsWith("https://relay.test/v1/chat/completions"))).toBe(true);
    expect(relay.calls[0].headers.authorization).toBe("Bearer sk-test-1234567890");
    expect(report.performance.ttftMs).not.toBeNull();
  });

  it("Claude usage residue → 明显掺水, verdict capped", async () => {
    install({ leakClaudeUsage: true });
    const report = await runDetection(input({}), undefined);
    const d = assessDilution(report);
    expect(report.verdict).not.toBe("passed");
    expect(d.level).toBe("diluted");
    expect(d.evidence[0].title).toBe("疑似冒充 OpenAI");
  });

  it("stripped tools / response_format → 疑似掺水 with capability evidence", async () => {
    install({ stripTools: true });
    const report = await runDetection(input({}), undefined);
    const r = byName(report);
    expect(r.function_calling.status).toBe("fail");
    expect(r.structured_output.status).toBe("fail");
    expect(r.structured_output.details.markdown_json_seen).toBe(true);
    const d = assessDilution(report);
    expect(d.level).toBe("suspect");
    expect(d.evidence.map((e) => e.title)).toEqual(expect.arrayContaining(["函数调用被剥离或不规范", "结构化输出没有生效"]));
  });

  it("long context: truncating relay fails at 100k and stops probing", async () => {
    install({ truncateChars: 250_000 });
    const report = await runDetection(input({ model: "gpt-4o", longContext: "standard" }), undefined);
    const lc = byName(report).long_context;
    expect(lc.status).toBe("fail");
    const tiers = lc.details.tiers_tested as Array<{ target_tokens: number; status: string }>;
    expect(tiers.map((t) => [t.target_tokens, t.status])).toEqual([
      [32_000, "pass"],
      [100_000, "fail"],
    ]);
    expect(lc.details.truncation_inferred_at_tokens).toBe(66_000);
    expect(assessDilution(report).evidence.some((e) => e.title === "长上下文被截断")).toBe(true);
  });

  it("relay serving gpt-5.4-mini for gpt-5.4 is caught by the model field", async () => {
    install({ respondModel: "gpt-5.4-mini" });
    const report = await runDetection(input({ model: "gpt-5.4", mode: "quick" }), undefined);
    const r = byName(report);
    expect(r.model_consistency.details.model_match).toBe(false);
    expect(assessDilution(report).evidence.map((e) => e.title)).toContain("返回的模型名和请求不一致");
  });

  it("quota error makes the run invalid instead of a low score", async () => {
    install({ failWith: { status: 403, body: '{"error":{"code":"insufficient_quota"}}' } });
    const report = await runDetection(input({ mode: "quick" }), undefined);
    expect(report.runError).toMatch(/余额不足/);
    expect(report.totalScore).toBe(0);
    expect(assessDilution(report).level).toBe("invalid");
  });

  it("stop button cancels in-flight work", async () => {
    install();
    const ctrl = new AbortController();
    ctrl.abort();
    const report = await runDetection(input({}), ctrl.signal);
    expect(report.cancelled).toBe(true);
    expect(report.runError).toMatch(/取消/);
  });
});

describe("Gemini", () => {
  it("genuine relay passes", async () => {
    install();
    const report = await runDetection(input({ protocol: "gemini", model: "gemini-2.5-flash", baseUrl: "https://relay.test" }), undefined);
    const r = byName(report);
    for (const n of ["basic_request", "model_info", "function_calling", "structured_output", "protocol", "integrity", "token_usage"]) {
      expect(r[n].status, `${n}: ${JSON.stringify(r[n].details).slice(0, 300)}`).toBe("pass");
    }
    expect(r.long_context).toBeUndefined();
    expect(assessDilution(report).level).toBe("clean");
  });
});

describe("Claude", () => {
  it("genuine relay: full mode passes incl. thinking signature, PDF and count_tokens", async () => {
    const relay = install();
    const report = await runDetection(input({ protocol: "anthropic", model: "claude-sonnet-4-6", mode: "full", baseUrl: "https://relay.test/v1" }), undefined);
    const r = byName(report);
    for (const n of ["identity", "behavioral_signature", "thinking_signature", "consistency", "knowledge", "pdf", "structured_output", "protocol", "integrity", "token_usage", "message_id"]) {
      expect(r[n].status, `${n}: ${JSON.stringify(r[n].details).slice(0, 400)}`).toBe("pass");
    }
    expect(r.token_usage.details.sub_checks.count_tokens.pass).toBe(true);
    expect(assessDilution(report).level).toBe("clean");
    const msgCall = relay.calls.find((c) => c.url.endsWith("/v1/messages"))!;
    expect(msgCall.url).toBe("https://relay.test/v1/messages");
    expect(msgCall.headers["x-api-key"]).toBe("sk-test-1234567890");
    expect(msgCall.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
  });

  it.each([
    ["claude-opus-5-5", "full"],
    ["claude-fable-5-2", "standard"],
    ["claude-sonnet-5-5", "full"],
    ["claude-haiku-5-5", "standard"],
    ["claude-opus-5", "standard"],
    ["claude-opus-4-7", "standard"],
  ] as const)("current model %s on a genuine relay: all applicable checks pass", async (model, mode) => {
    const relay = install();
    const report = await runDetection(input({ protocol: "anthropic", model, mode }), undefined);
    const failing = report.results.filter((x) => x.status === "fail" || x.status === "error");
    expect(failing.map((x) => `${x.name}: ${x.error ?? JSON.stringify(x.details).slice(0, 300)}`)).toEqual([]);
    expect(byName(report).thinking_signature.status).toBe("pass");
    expect(assessDilution(report).level).toBe("clean");
    // No request the real API would reject was sent.
    for (const c of relay.calls) {
      if (!c.url.endsWith("/v1/messages") || !c.body) continue;
      expect(c.body.temperature, model).toBeUndefined();
    }
  });

  it("relay serving Opus 5 for Opus 5.5 is caught by the model field", async () => {
    install({ respondModel: "claude-opus-5" });
    const report = await runDetection(input({ protocol: "anthropic", model: "claude-opus-5-5", mode: "quick" }), undefined);
    expect(byName(report).consistency.details.model_match).toBe(false);
    expect(assessDilution(report).evidence.map((e) => e.title)).toContain("返回的模型名和请求不一致");
  });

  it("other model behind a Claude name → 明显掺水 with signature and identity evidence", async () => {
    install({ fakeClaude: true });
    const report = await runDetection(input({ protocol: "anthropic", model: "claude-sonnet-4-6", mode: "quick" }), undefined);
    const d = assessDilution(report);
    expect(d.level).toBe("diluted");
    const titles = d.evidence.map((e) => e.title);
    expect(titles).toContain("没有返回 thinking 块");
    expect(titles.some((t) => t.startsWith("模型自称"))).toBe(true);
    expect(titles).toContain("响应的 model 字段不是 Claude");
    expect(report.detectedNonAnthropicBrands).toEqual(expect.arrayContaining(["ChatGPT", "OpenAI"]));
  });

  it("long context sizes with count_tokens and passes on a full-window relay", async () => {
    install();
    const report = await runDetection(input({ protocol: "anthropic", model: "claude-haiku-4-5", longContext: "standard" }), undefined);
    const lc = byName(report).long_context;
    expect(lc.status).toBe("pass");
    const tiers = lc.details.tiers_tested as Array<{ status: string; input_tokens_precounted: number }>;
    expect(tiers.map((t) => t.status)).toEqual(["pass", "pass", "pass"]);
    expect(tiers[2].input_tokens_precounted).toBeLessThanOrEqual(200_000 - 500);
  });
});

describe("probe", () => {
  it("lists and buckets relay models with preferred defaults", async () => {
    install();
    const r = await listModels("https://relay.test/v1", "sk-test-1234567890");
    expect(r.ok).toBe(true);
    expect(r.byProtocol.openai).toEqual(["gpt-4o-mini", "gpt-3.5-turbo"]);
    expect(r.best.openai).toBe("gpt-4o-mini");
    expect(r.best.anthropic).toBe("claude-sonnet-4-6");
    expect(r.all).toContain("deepseek-v3");
  });

  it("preflight surfaces the upstream error", async () => {
    install({ failWith: { status: 404, body: '{"error":"model_not_found"}' } });
    expect(await preflight("openai", "https://relay.test", "sk-test-1234567890", "gpt-x")).toMatch(/HTTP 404/);
    install();
    expect(await preflight("anthropic", "https://relay.test", "sk-test-1234567890", "claude-haiku-4-5")).toBeNull();
  });
});

describe("OpenAI newer models", () => {
  it("drops temperature after a 400 that names it, then every check runs", async () => {
    const relay = install({ rejectTemperature: true });
    const report = await runDetection(input({ model: "gpt-7-preview" }), undefined);
    const failing = report.results.filter((x) => x.status === "fail" || x.status === "error");
    expect(failing.map((x) => x.name)).toEqual([]);
    const chatCalls = relay.calls.filter((c) => c.url.endsWith("/chat/completions"));
    // Only the first request of each concurrent detector may still carry it.
    expect(chatCalls.filter((c) => c.body?.temperature !== undefined).length).toBeLessThanOrEqual(3);
  });

  it("GPT-6 style: function calling falls back to the Responses API", async () => {
    const relay = install({ toolsOnlyOnResponses: true });
    const report = await runDetection(input({ model: "gpt-6.2-sol" }), undefined);
    const fc = byName(report).function_calling;
    expect(fc.status).toBe("pass");
    expect(fc.details.api).toBe("responses");
    expect(relay.calls.some((c) => c.url === "https://relay.test/v1/responses")).toBe(true);
    // gpt-6* is known to reject temperature: never sent.
    expect(relay.calls.every((c) => c.body?.temperature === undefined)).toBe(true);
  });
});

describe("国产模型", () => {
  const dom = (over: Partial<RunInput>) => input({ protocol: "domestic", baseUrl: "https://relay.test/v1", mode: "standard", ...over });

  it("genuine DeepSeek relay: all 8 checks pass, own fingerprint seen", async () => {
    const relay = install({ vendorFields: "deepseek" });
    const report = await runDetection(dom({ model: "deepseek-v4-pro" }), undefined);
    const r = byName(report);
    for (const n of ["basic_request", "model_consistency", "vendor_identity", "vendor_fingerprint", "token_usage", "function_calling", "structured_output", "integrity"]) {
      expect(r[n].status, `${n}: ${r[n].error ?? JSON.stringify(r[n].details).slice(0, 300)}`).toBe("pass");
    }
    expect(r.vendor_fingerprint.details.own_fingerprints).toContain("prompt_cache_hit_tokens / prompt_cache_miss_tokens");
    expect(assessDilution(report).level).toBe("clean");
    const body = relay.calls.find((c) => c.url.endsWith("/chat/completions"))!.body!;
    expect(body.temperature).toBeUndefined();
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it("GLM: thinking is switched off on ordinary probes", async () => {
    const relay = install();
    const report = await runDetection(dom({ model: "glm-5.3", mode: "quick" }), undefined);
    expect(assessDilution(report).level).toBe("clean");
    expect(relay.calls.find((c) => c.url.endsWith("/chat/completions"))!.body!.thinking).toEqual({ type: "disabled" });
  });

  it("Kimi name, but answers as Claude with Anthropic usage residue → 明显掺水", async () => {
    install({ fakeIdentity: true, leakClaudeUsage: true });
    const report = await runDetection(dom({ model: "kimi-k3" }), undefined);
    const d = assessDilution(report);
    expect(d.level).toBe("diluted");
    const titles = d.evidence.map((e) => e.title);
    expect(titles).toContain("模型自称：Claude / Anthropic");
    expect(titles).toContain("响应里有别家厂商的字段");
  });

  it("DeepSeek fields behind a MiniMax name are caught", async () => {
    install({ vendorFields: "deepseek" });
    const report = await runDetection(dom({ model: "MiniMax-M3", mode: "quick" }), undefined);
    expect(byName(report).vendor_fingerprint.details.issues.map((i: { code: string }) => i.code)).toContain("usage_contains_deepseek_fields");
    expect(assessDilution(report).level).toBe("diluted");
  });

  it("flash served for pro shows as a same-vendor swap; another vendor's model name is critical", async () => {
    install({ respondModel: "deepseek-flash" });
    let d = assessDilution(await runDetection(dom({ model: "deepseek-v4-pro", mode: "quick" }), undefined));
    expect(d.level).toBe("suspect");
    expect(d.evidence.map((e) => e.title)).toContain("返回的是同厂商的另一个型号");
    install({ respondModel: "qwen3-max" });
    d = assessDilution(await runDetection(dom({ model: "glm-5.3", mode: "quick" }), undefined));
    expect(d.level).toBe("diluted");
    expect(d.evidence.map((e) => e.title)).toContain("响应的 model 字段是别家的模型");
  });

  it("unknown vendor needs a manual choice; an explicit vendor works with any relay model name", async () => {
    install();
    await expect(runDetection(dom({ model: "ds-pro" }), undefined)).rejects.toThrow(/厂商/);
    install({ vendorFields: "deepseek" });
    const report = await runDetection(dom({ model: "ds-pro", vendor: "deepseek", mode: "quick" }), undefined);
    expect(byName(report).vendor_identity.status).toBe("fail"); // mock answers generically for unknown names
    expect(report.runError).toBeNull();
  });
});
