// Top-level detection entry: run all detectors for one relay + model and
// assemble the report. Mirrors Veridrop web/jobs.py `_run` (AGPL-3.0), plus a
// plain-language "掺水" verdict built from the strongest signals.

import { runDetectors, type ProgressEvent } from "./core/runner";
import { computeTotal, effectiveVerdict, fatalRunError, summaryText } from "./core/scorer";
import { configForMode, maskApiKey, type DetectionReport, type DetectorResult, type Mode, type Protocol } from "./core/types";
import { isObject } from "./core/util";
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
    return { level: "invalid", headline: report.cancelled ? "已取消" : "检测无效", evidence: [] };
  }
  const ev: Evidence[] = [];
  const add = (level: Evidence["level"], title: string, body: string) => ev.push({ level, title, body });

  // --- 冒牌模型 ---
  const thinking = get(report, "thinking_signature");
  if (thinking && thinking.status !== "skip") {
    const d = thinking.details;
    if (thinking.status === "error") {
      add("warn", "思维签名探针请求失败", `开启 thinking 的请求被拒绝：${thinking.error ?? ""}`.trim());
    } else if (d.evaluation === "no_thinking_block") {
      add("critical", "没有返回 thinking 块", "请求开启了 thinking，响应里却没有 thinking 块。官方 Claude 一定会返回，这通常意味着后端不是 Claude，或中转站把参数丢了。");
    } else if (d.evaluation === "thinking_block_but_no_signature") {
      add("critical", "thinking 块没有签名", "有 thinking 块但没有 Anthropic 服务端生成的 signature，常见于用别的模型伪造 thinking 输出。");
    }
  }
  if (report.detectedNonAnthropicBrands.length) {
    add("critical", `模型自称：${report.detectedNonAnthropicBrands.join(" / ")}`, `问「你是谁」时回答里出现了其他厂商品牌。原话：${(report.selfReportedIdentity ?? "").slice(0, 160)}`);
  }
  const msgId = get(report, "message_id");
  if (msgId && Array.isArray(msgId.details.violations) && msgId.details.violations.includes("model_not_claude")) {
    add("critical", "响应的 model 字段不是 Claude", `实际返回：${msgId.details.samples?.model_not_claude ?? "?"}`);
  }
  if (report.protocol === "domestic") addDomesticEvidence(report, add);
  for (const name of ["consistency", "model_consistency", "model_info"]) {
    const r = get(report, name);
    if (r && r.status !== "error" && r.details.model_match === false) {
      add("warn", "返回的模型名和请求不一致", `请求 ${r.details.request_model}，响应写的是 ${r.details.response_model || "(空)"}。`);
    }
    if (r && r.details.stability_label === "highly_anomalous") {
      add("warn", "同一问题多次回答长度波动很大", `temperature=0 下输出 token 序列 ${JSON.stringify(r.details.output_tokens_seq ?? r.details.completion_tokens_seq)}，可能在多个后端之间轮换。`);
    }
  }
  const protocol = get(report, "protocol");
  if (protocol && report.protocol === "openai") {
    const codes = new Set((Array.isArray(protocol.details.issues) ? protocol.details.issues : []).filter(isObject).map((i: { code?: string }) => i.code));
    if (codes.has("usage_contains_claude_fields") || codes.has("usage_contains_gemini_fields") || codes.has("usage_source_non_openai")) {
      add("critical", "疑似冒充 OpenAI", "usage 里出现了 Anthropic / Google 后端才有的字段（如 claude_cache_creation_*、gemini_*，或 usage_source 自报非 openai）。请求很可能被转给了别家模型再包装成 OpenAI 响应。");
    } else if (codes.has("usage_mixed_token_fields")) {
      add("warn", "响应里有格式转换层的痕迹", "usage 同时有 prompt_tokens 和 input_tokens 两套字段，说明中间有转换层，但还不能确定换了后端。");
    }
  }

  // --- 能力阉割 ---
  const so = get(report, "structured_output");
  if (failed(so)) {
    add("warn", report.protocol === "anthropic" ? "工具调用（tool_use）没有生效" : "结构化输出没有生效", String(so!.details.evaluation_zh ?? so!.error ?? "强制工具 / JSON schema 的请求没有得到规范的结果。"));
  }
  const fc = get(report, "function_calling");
  if (failed(fc)) add("warn", "函数调用被剥离或不规范", String(fc!.details.evaluation_zh ?? fc!.error ?? ""));
  const pdf = get(report, "pdf");
  if (failed(pdf)) add("warn", "PDF 读取能力缺失", pdf!.error ? `带 PDF 的请求被拒绝：${pdf!.error}` : "模型没有读出 PDF 里的标识串，中转站可能剥离了文档内容。");

  // --- 计费虚报 ---
  for (const name of ["token_usage", "token_billing"]) {
    const r = get(report, name);
    if (r && r.status === "fail") add("warn", "Token 计数有虚报风险", String(r.details.evaluation_zh ?? ""));
  }
  const integ = get(report, "integrity");
  const inTok = integ?.details.sub_checks?.input_tokens;
  if (report.protocol === "anthropic" && isObject(inTok) && inTok.pass === false && typeof inTok.stream === "number") {
    add("warn", "流式和非流式的输入 token 对不上", `同一个问题非流式 ${inTok.ns}、流式 ${inTok.stream} 个输入 token，可能在某条路径上注入了系统提示词或多算了 token。`);
  }

  // --- 上下文缩水 ---
  const lc = get(report, "long_context");
  if (lc && lc.status === "fail") add("critical", "长上下文被截断", String(lc.details.summary ?? ""));

  const hasCritical = ev.some((e) => e.level === "critical");
  const level: DilutionLevel = hasCritical ? "diluted" : ev.length || report.verdict !== "passed" ? "suspect" : "clean";
  const headline = level === "diluted" ? "明显掺水" : level === "suspect" ? "疑似掺水" : "未发现掺水";
  return { level, headline, evidence: ev.sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1)) };
}

/** Domestic models: identity, vendor fingerprints and the `model` field. */
function addDomesticEvidence(report: DetectionReport, add: (level: Evidence["level"], title: string, body: string) => void): void {
  const identity = get(report, "vendor_identity");
  if (identity && identity.status !== "error") {
    const foreign: string[] = Array.isArray(identity.details.foreign_brands) ? identity.details.foreign_brands : [];
    const text = String(identity.details.response_text ?? "").slice(0, 160);
    if (foreign.length && !identity.details.own_brand_found) {
      add("critical", `模型自称：${foreign.join(" / ")}`, `问「你是谁」时没有提到 ${identity.details.expected_vendor}，反而说自己是别家的模型。原话：${text}`);
    } else if (foreign.length) {
      add("warn", "自我介绍里提到了别家模型", `原话：${text}`);
    }
  }
  const fp = get(report, "vendor_fingerprint");
  const fpIssues = (Array.isArray(fp?.details.issues) ? fp!.details.issues : []).filter(isObject);
  const critical = fpIssues.filter((i: { severity?: string }) => i.severity === "critical");
  if (critical.length) {
    add("critical", "响应里有别家厂商的字段", critical.map((i: { message?: string }) => i.message).join("；") + "。中转站很可能把请求转给了别家模型再包装。");
  }
  for (const i of fpIssues.filter((x: { severity?: string }) => x.severity === "major")) {
    add("warn", String(i.message), "");
  }
  const mc = get(report, "model_consistency");
  for (const i of (Array.isArray(mc?.details.issues) ? mc!.details.issues : []).filter(isObject)) {
    if (i.code === "foreign_model") add("critical", "响应的 model 字段是别家的模型", `请求 ${mc!.details.request_model}，响应写的是 ${i.actual}。`);
    else if (i.code === "same_vendor_other_model") add("warn", "返回的是同厂商的另一个型号", `请求 ${mc!.details.request_model}，响应写的是 ${i.actual}，可能是便宜型号冒充（如 flash 冒充 pro）。`);
    else add("warn", "返回的模型名和请求不一致", String(i.message ?? ""));
  }
}
