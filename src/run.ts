// Top-level detection entry: run all detectors for one relay + model and
// assemble the report. Mirrors Veridrop web/jobs.py `_run` (AGPL-3.0), plus a
// plain-language "掺水" verdict built from the strongest signals.

import { runDetectors, type ProgressEvent } from "./core/runner";
import { computeTotal, effectiveVerdict, fatalRunError, summaryText } from "./core/scorer";
import { configForMode, maskApiKey, type DetectionReport, type DetectorResult, type Mode, type Protocol } from "./core/types";
import { isObject } from "./core/util";
import { tr } from "./i18n";
import { PROTOCOLS } from "./protocols";
import { vendorById, vendorFromModel } from "./protocols/domestic/vendors";

export type LongContextOption = "off" | "standard" | "extreme";

export interface RunInput {
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  mode: Mode;
  longContext: LongContextOption;
  /** Domestic models: vendor id; inferred from the model name when omitted. */
  vendor?: string;
  /** Domestic models: official model name, when `model` is the relay's own name for it. */
  officialModel?: string;
}

export async function runDetection(
  input: RunInput,
  signal: AbortSignal | undefined,
  onProgress?: (e: ProgressEvent) => void,
): Promise<DetectionReport> {
  const def = PROTOCOLS[input.protocol];
  const longContext = def.supportsLongContext ? input.longContext : "off";
  // Long-context only runs in full mode (the other modes don't select it).
  const mode: Mode = longContext !== "off" ? "full" : input.mode;
  const config = configForMode(mode, {
    includeLongContext: longContext !== "off",
    includeLongContextExtreme: longContext === "extreme",
  });
  // 1M-token probes take minutes upstream, plus a possible 75 s TPM wait.
  if (longContext === "extreme") config.overallTimeoutS = Math.max(config.overallTimeoutS, 900);
  else if (longContext === "standard") config.overallTimeoutS = Math.max(config.overallTimeoutS, 300);

  const spec = def.buildSpec(input.baseUrl, input.apiKey, config, {
    model: input.model,
    vendor: input.vendor,
    officialModel: input.officialModel,
  });
  const vendor = input.protocol === "domestic" ? (vendorById(input.vendor) ?? vendorFromModel(input.officialModel ?? input.model)) : null;
  const outcome = await runDetectors(spec, config, input.model, signal, onProgress);

  let runError = fatalRunError(outcome.results);
  if (outcome.cancelled) runError = "检测已取消，结果不完整";
  const score = runError ? 0 : computeTotal(outcome.results);
  const verdict = effectiveVerdict(score, outcome.results);

  const identity = outcome.results.find((r) => r.name === "identity");
  const selfId = identity && typeof identity.details.response_text === "string" ? identity.details.response_text.trim() || null : null;
  const brands = identity && Array.isArray(identity.details.detected_non_anthropic_brands) ? identity.details.detected_non_anthropic_brands.filter((b: unknown) => typeof b === "string") : [];

  return {
    id: crypto.randomUUID(),
    protocol: input.protocol,
    tier: def.tier,
    tierTitle: def.tierTitle,
    tierMessage: def.tierMessage,
    baseUrl: def.normalizeBaseUrl(input.baseUrl),
    apiKeyMasked: maskApiKey(input.apiKey),
    targetModel: input.model,
    mode,
    timestamp: new Date().toISOString(),
    totalScore: score,
    verdict,
    results: orderResults(outcome.results, def.display.map(([n]) => n)),
    performance: outcome.performance,
    summary: runError ?? summaryText(score, verdict),
    runError,
    cancelled: outcome.cancelled,
    selfReportedIdentity: selfId,
    detectedNonAnthropicBrands: brands,
    ...(vendor ? { vendorLabel: vendor.label } : {}),
    ...(input.officialModel && input.officialModel !== input.model ? { officialModel: input.officialModel } : {}),
  };
}

function orderResults(results: DetectorResult[], order: string[]): DetectorResult[] {
  const idx = (n: string) => {
    const i = order.indexOf(n);
    return i === -1 ? order.length : i;
  };
  return [...results].sort((a, b) => idx(a.name) - idx(b.name));
}

// ---------------------------------------------------------------------------
// 掺水结论

export type Evidence = { level: "critical" | "warn"; title: string; body: string };
export type DilutionLevel = "clean" | "suspect" | "diluted" | "invalid";

export interface Dilution {
  level: DilutionLevel;
  headline: string;
  evidence: Evidence[];
}

const get = (report: DetectionReport, name: string) => report.results.find((r) => r.name === name);
const failed = (r: DetectorResult | undefined) => !!r && (r.status === "fail" || r.status === "error");

/** Turn detector results into the evidence a user cares about: is this relay watered down? */
export function assessDilution(report: DetectionReport): Dilution {
  if (report.runError) {
    return { level: "invalid", headline: report.cancelled ? tr("已取消", "Cancelled") : tr("检测无效", "Invalid run"), evidence: [] };
  }
  const ev: Evidence[] = [];
  const add = (level: Evidence["level"], title: string, body: string) => ev.push({ level, title, body });

  // --- 冒牌模型 ---
  const thinking = get(report, "thinking_signature");
  if (thinking && thinking.status !== "skip") {
    const d = thinking.details;
    if (thinking.status === "error") {
      add("warn", tr("思维签名探针请求失败", "Thinking-signature probe failed"), `${tr("开启 thinking 的请求被拒绝：", "The request with thinking enabled was rejected: ")}${thinking.error ?? ""}`.trim());
    } else if (d.evaluation === "no_thinking_block") {
      add(
        "critical",
        tr("没有返回 thinking 块", "No thinking block returned"),
        tr(
          "请求开启了 thinking，响应里却没有 thinking 块。官方 Claude 一定会返回，这通常意味着后端不是 Claude，或中转站把参数丢了。",
          "Thinking was enabled but the response has no thinking block. Genuine Claude always returns one, so the backend is probably not Claude, or the relay dropped the parameter.",
        ),
      );
    } else if (d.evaluation === "thinking_block_but_no_signature") {
      add(
        "critical",
        tr("thinking 块没有签名", "Thinking block has no signature"),
        tr(
          "有 thinking 块但没有 Anthropic 服务端生成的 signature，常见于用别的模型伪造 thinking 输出。",
          "There is a thinking block but no signature generated by Anthropic's servers — typical of another model faking thinking output.",
        ),
      );
    }
  }
  if (report.detectedNonAnthropicBrands.length) {
    add(
      "critical",
      `${tr("模型自称：", "Model claims to be: ")}${report.detectedNonAnthropicBrands.join(" / ")}`,
      `${tr("问「你是谁」时回答里出现了其他厂商品牌。原话：", "Asked who it is, the model named another vendor. Its answer: ")}${(report.selfReportedIdentity ?? "").slice(0, 160)}`,
    );
  }
  const msgId = get(report, "message_id");
  if (msgId && Array.isArray(msgId.details.violations) && msgId.details.violations.includes("model_not_claude")) {
    add("critical", tr("响应的 model 字段不是 Claude", "Response `model` field is not Claude"), `${tr("实际返回：", "Actual value: ")}${msgId.details.samples?.model_not_claude ?? "?"}`);
  }
  if (report.protocol === "domestic") addDomesticEvidence(report, add);
  for (const name of ["consistency", "model_consistency", "model_info"]) {
    const r = get(report, name);
    if (r && r.status !== "error" && r.details.model_match === false) {
      add(
        "warn",
        tr("返回的模型名和请求不一致", "Returned model name differs from the request"),
        tr(`请求 ${r.details.request_model}，响应写的是 ${r.details.response_model || "(空)"}。`, `Requested ${r.details.request_model}, response says ${r.details.response_model || "(empty)"}.`),
      );
    }
    if (r && r.details.stability_label === "highly_anomalous") {
      const seq = JSON.stringify(r.details.output_tokens_seq ?? r.details.completion_tokens_seq);
      add(
        "warn",
        tr("同一问题多次回答长度波动很大", "Answer length varies a lot for the same question"),
        tr(`temperature=0 下输出 token 序列 ${seq}，可能在多个后端之间轮换。`, `Output tokens at temperature=0: ${seq} — the relay may be rotating between backends.`),
      );
    }
  }
  const protocol = get(report, "protocol");
  if (protocol && report.protocol === "openai") {
    const codes = new Set((Array.isArray(protocol.details.issues) ? protocol.details.issues : []).filter(isObject).map((i: { code?: string }) => i.code));
    if (codes.has("usage_contains_claude_fields") || codes.has("usage_contains_gemini_fields") || codes.has("usage_source_non_openai")) {
      add(
        "critical",
        tr("疑似冒充 OpenAI", "Likely impersonating OpenAI"),
        tr(
          "usage 里出现了 Anthropic / Google 后端才有的字段（如 claude_cache_creation_*、gemini_*，或 usage_source 自报非 openai）。请求很可能被转给了别家模型再包装成 OpenAI 响应。",
          "The usage object contains fields only Anthropic / Google backends produce (e.g. claude_cache_creation_*, gemini_*, or a non-OpenAI usage_source). The request was most likely sent to another vendor's model and wrapped as an OpenAI response.",
        ),
      );
    } else if (codes.has("usage_mixed_token_fields")) {
      add(
        "warn",
        tr("响应里有格式转换层的痕迹", "Signs of a format-translation layer"),
        tr(
          "usage 同时有 prompt_tokens 和 input_tokens 两套字段，说明中间有转换层，但还不能确定换了后端。",
          "Usage has both prompt_tokens and input_tokens fields, so there is a translation layer in between — not yet proof of a different backend.",
        ),
      );
    }
  }

  // --- 能力阉割 ---
  const so = get(report, "structured_output");
  if (failed(so)) {
    add(
      "warn",
      report.protocol === "anthropic" ? tr("工具调用（tool_use）没有生效", "Tool use (tool_use) did not work") : tr("结构化输出没有生效", "Structured output did not work"),
      tr(String(so!.details.evaluation_zh ?? so!.error ?? "强制工具 / JSON schema 的请求没有得到规范的结果。"), so!.error ?? "A forced tool / JSON-schema request did not get a well-formed result."),
    );
  }
  const fc = get(report, "function_calling");
  if (failed(fc)) {
    add(
      "warn",
      tr("函数调用被剥离或不规范", "Function calling stripped or malformed"),
      tr(String(fc!.details.evaluation_zh ?? fc!.error ?? ""), fc!.error ?? "A request that required a tool call did not get well-formed tool_calls back."),
    );
  }
  const pdf = get(report, "pdf");
  if (failed(pdf)) {
    add(
      "warn",
      tr("PDF 读取能力缺失", "PDF input not supported"),
      pdf!.error
        ? `${tr("带 PDF 的请求被拒绝：", "The request with a PDF was rejected: ")}${pdf!.error}`
        : tr("模型没有读出 PDF 里的标识串，中转站可能剥离了文档内容。", "The model did not read the marker string in the PDF; the relay may have stripped the document."),
    );
  }

  // --- 计费虚报 ---
  for (const name of ["token_usage", "token_billing"]) {
    const r = get(report, name);
    if (r && r.status === "fail") {
      add(
        "warn",
        tr("Token 计数有虚报风险", "Token counts may be inflated"),
        tr(String(r.details.evaluation_zh ?? ""), "Usage doesn't add up, the prompt-token delta is implausible, output tokens exceed the cap, or stream and non-stream counts disagree."),
      );
    }
  }
  const integ = get(report, "integrity");
  const inTok = integ?.details.sub_checks?.input_tokens;
  if (report.protocol === "anthropic" && isObject(inTok) && inTok.pass === false && typeof inTok.stream === "number") {
    add(
      "warn",
      tr("流式和非流式的输入 token 对不上", "Stream and non-stream input tokens disagree"),
      tr(
        `同一个问题非流式 ${inTok.ns}、流式 ${inTok.stream} 个输入 token，可能在某条路径上注入了系统提示词或多算了 token。`,
        `The same prompt counted ${inTok.ns} input tokens non-streamed and ${inTok.stream} streamed — one path may inject a system prompt or over-count.`,
      ),
    );
  }

  // --- 上下文缩水 ---
  const lc = get(report, "long_context");
  if (lc && lc.status === "fail") {
    add("critical", tr("长上下文被截断", "Long context is truncated"), tr(String(lc.details.summary ?? ""), longContextFailEn(lc)));
  }

  const hasCritical = ev.some((e) => e.level === "critical");
  const level: DilutionLevel = hasCritical ? "diluted" : ev.length || report.verdict !== "passed" ? "suspect" : "clean";
  const headline =
    level === "diluted" ? tr("明显掺水", "Clearly diluted") : level === "suspect" ? tr("疑似掺水", "Suspected dilution") : tr("未发现掺水", "No dilution found");
  return { level, headline, evidence: ev.sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1)) };
}

function longContextFailEn(lc: DetectorResult): string {
  const tiers = Array.isArray(lc.details.tiers_tested) ? lc.details.tiers_tested : [];
  const bad = tiers.find((t: { status?: string }) => t.status === "fail");
  if (!bad) return "Needle recall failed: the relay probably truncates long input or routes to a smaller-window model.";
  return `Recall failed at ${Math.floor(bad.target_tokens / 1000)}k tokens (${bad.needles_found}/${bad.needles_total} needles) — the relay probably truncates at this size or routes to a smaller-window model.`;
}

const FINGERPRINT_EN: Record<string, string> = {
  usage_contains_claude_fields: "usage contains Claude / Anthropic-only fields",
  usage_contains_gemini_fields: "usage contains Gemini-only fields",
  usage_source_other_vendor: "usage reports a different vendor as its source",
  usage_contains_deepseek_fields: "usage contains DeepSeek-only cache counters",
  minimax_envelope: "the response has MiniMax's base_resp field",
  anthropic_message_id: "the response id uses Anthropic's msg_ format",
  anthropic_usage_shape: "usage uses Anthropic's input_tokens / output_tokens",
  deepseek_cache_sum_mismatch: "cache hit + miss ≠ prompt_tokens; the counts were altered",
};

/** Domestic models: identity, vendor fingerprints and the `model` field. */
function addDomesticEvidence(report: DetectionReport, add: (level: Evidence["level"], title: string, body: string) => void): void {
  const identity = get(report, "vendor_identity");
  if (identity && identity.status !== "error") {
    const foreign: string[] = Array.isArray(identity.details.foreign_brands) ? identity.details.foreign_brands : [];
    const text = String(identity.details.response_text ?? "").slice(0, 160);
    if (foreign.length && !identity.details.own_brand_found) {
      add(
        "critical",
        `${tr("模型自称：", "Model claims to be: ")}${foreign.join(" / ")}`,
        tr(
          `问「你是谁」时没有提到 ${identity.details.expected_vendor}，反而说自己是别家的模型。原话：${text}`,
          `Asked who it is, it did not mention ${identity.details.expected_vendor} and named another vendor instead. Its answer: ${text}`,
        ),
      );
    } else if (foreign.length) {
      add("warn", tr("自我介绍里提到了别家模型", "Self-introduction mentions another vendor"), `${tr("原话：", "Its answer: ")}${text}`);
    }
  }
  const fp = get(report, "vendor_fingerprint");
  const fpIssues = (Array.isArray(fp?.details.issues) ? fp!.details.issues : []).filter(isObject);
  const msg = (i: { code?: string; message?: string }) => tr(String(i.message ?? ""), FINGERPRINT_EN[String(i.code)] ?? String(i.code));
  const critical = fpIssues.filter((i: { severity?: string }) => i.severity === "critical");
  if (critical.length) {
    add(
      "critical",
      tr("响应里有别家厂商的字段", "Response contains another vendor's fields"),
      critical.map(msg).join(tr("；", "; ")) +
        tr("。中转站很可能把请求转给了别家模型再包装。", ". The relay most likely forwarded the request to another vendor's model and rewrapped it."),
    );
  }
  for (const i of fpIssues.filter((x: { severity?: string }) => x.severity === "major")) add("warn", msg(i), "");
  const mc = get(report, "model_consistency");
  for (const i of (Array.isArray(mc?.details.issues) ? mc!.details.issues : []).filter(isObject)) {
    const req = mc!.details.request_model;
    if (i.code === "foreign_model") {
      add("critical", tr("响应的 model 字段是别家的模型", "Response `model` field names another vendor's model"), tr(`请求 ${req}，响应写的是 ${i.actual}。`, `Requested ${req}, response says ${i.actual}.`));
    } else if (i.code === "same_vendor_other_model") {
      add(
        "warn",
        tr("返回的是同厂商的另一个型号", "A different model from the same vendor was returned"),
        tr(`请求 ${req}，响应写的是 ${i.actual}，可能是便宜型号冒充（如 flash 冒充 pro）。`, `Requested ${req}, response says ${i.actual} — possibly a cheaper model passed off as the one you asked for (e.g. flash as pro).`),
      );
    } else {
      add("warn", tr("返回的模型名和请求不一致", "Returned model name differs from the request"), tr(String(i.message ?? ""), `Response model: ${i.actual ?? "(empty)"}`));
    }
  }
}
