// Report page and the shared row/badge helpers.

import type { DetectionReport, DetectorResult } from "../core/types";
import { PROTOCOLS } from "../protocols";
import { assessDilution, type DilutionLevel } from "../run";
import { code, h, icon } from "./dom";

/** One-line explanation of what each detector checks. */
export const DETECTOR_HELP: Record<string, string> = {
  identity: "问「你是谁」，看是否自称 Claude / Anthropic",
  behavioral_signature: "Claude 典型的格式与拒答风格（弱信号）",
  thinking_signature: "thinking 的服务端签名，换了模型就给不出来",
  consistency: "响应 model 字段 + 同题多次输出是否稳定",
  model_consistency: "响应 model 字段 + 同题多次输出是否稳定",
  model_info: "响应 model 字段 + 同题多次输出是否稳定",
  knowledge: "Anthropic 公司常识题",
  pdf: "上传 PDF 能否读出里面的标识串",
  structured_output: "强制工具调用 / JSON schema 是否生效",
  function_calling: "强制 tool_choice 时是否返回规范的 tool_calls",
  protocol: "响应字段是否符合官方规范，有无别家厂商的残留字段",
  integrity: "流式与非流式的结果、token 是否一致",
  token_usage: "usage 计数是否自洽，有无虚报",
  token_billing: "usage 计数是否自洽，有无虚报",
  message_id: "msg_ / toolu_ 等 ID 前缀，model 是否为 Claude",
  basic_request: "最简单的请求能否正常回答",
  long_context: "大海捞针：上下文窗口有没有被截断",
  vendor_identity: "问「你是谁」，看是否自称该厂商的模型",
  vendor_fingerprint: "响应里有没有别家厂商 API 才有的字段",
};

/** Domestic checks that differ from the same-named Claude / OpenAI checks. */
export const DOMESTIC_HELP: Record<string, string> = {
  model_consistency: "每个响应的 model 字段是否就是请求的型号",
  function_calling: "要求调用工具时是否返回规范的 tool_calls",
  structured_output: "JSON 模式（json_object）是否生效",
  integrity: "流式与非流式的回答、结束原因是否一致",
  token_usage: "usage 是否自洽，输入 token 增量是否合理",
};

export function helpFor(protocol: string, name: string): string {
  return (protocol === "domestic" ? DOMESTIC_HELP[name] : undefined) ?? DETECTOR_HELP[name] ?? "";
}

const SKIP_REASON: Record<string, string> = {
  "mode-excluded": "当前检测深度不包含此项",
  "model-excluded": "该模型不支持此项（如不支持 thinking）",
  "no-observations": "没有可观察的响应",
  "no observations": "没有可观察的响应",
  "insufficient-token-usage": "接口没返回足够的 usage，无法判断",
  "missing-usage": "接口没返回 usage，无法判断",
};

export type RowKind = "ok" | "warn" | "fail" | "muted";

export function badgeFor(r: DetectorResult): { text: string; kind: RowKind } {
  if (r.status === "pass") return { text: "通过", kind: "ok" };
  if (r.status === "skip") {
    if (r.name === "long_context") return r.details.opt_in ? { text: "无法判断", kind: "muted" } : { text: "未开启", kind: "muted" };
    if (r.name === "token_usage" || r.name === "token_billing") return { text: "无法判断", kind: "muted" };
    return { text: "跳过", kind: "muted" };
  }
  if (r.status === "error") return { text: "异常", kind: "fail" };
  return r.score >= 70 ? { text: "警告", kind: "warn" } : { text: "未通过", kind: "fail" };
}

function describe(r: DetectorResult, protocol: string): string {
  const d = r.details;
  if (r.status === "skip") {
    const reason = String(d.skip_reason ?? d.reason ?? "");
    if (r.name === "long_context" && reason === "mode-excluded") return "没有勾选长上下文检测（勾选后自动按完整深度检测）";
    return SKIP_REASON[reason] ?? reason;
  }
  if (r.error) return r.error.length > 200 ? r.error.slice(0, 200) + "…" : r.error;
  for (const k of ["summary", "evaluation_zh"]) if (typeof d[k] === "string") return d[k];
  return helpFor(protocol, r.name);
}

export const DILUTION_KIND: Record<DilutionLevel, RowKind> = { clean: "ok", suspect: "warn", diluted: "fail", invalid: "muted" };

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function modeLabel(mode: string): string {
  return mode === "quick" ? "快速" : mode === "standard" ? "标准" : "完整";
}

export function subjectLabel(r: DetectionReport): string {
  return r.vendorLabel ?? PROTOCOLS[r.protocol].label;
}

const PROTOCOL_TAG: Record<string, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini", domestic: "国产模型" };

export interface ReportActions {
  onRerun: () => void;
  onDelete: () => void;
}

export function renderReport(report: DetectionReport, actions: ReportActions): HTMLElement {
  const dil = assessDilution(report);
  const kind = DILUTION_KIND[dil.level];
  const score = Math.round(report.totalScore);
  const def = PROTOCOLS[report.protocol];

  const copyBtn = h("button", { class: "btn btn-sm", type: "button" }, "复制 JSON");
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制 JSON"), 1500);
  });

  const head = h(
    "section",
    { class: "result-head" },
    h(
      "div",
      {},
      h("h1", {}, `${hostOf(report.baseUrl)} ${subjectLabel(report)} 中转站检测报告`, h("span", { class: "tag" }, `${PROTOCOL_TAG[report.protocol]} · ${report.tierTitle}`)),
      h(
        "div",
        { class: "meta" },
        h("strong", {}, report.runError ? "检测无效" : `${score}/100 · ${report.summary}`),
        " · 模型 ",
        code(report.targetModel),
        report.officialModel ? `（官方型号 ${report.officialModel}）` : null,
        " · 模式 ",
        code(modeLabel(report.mode)),
        " · 中转站 ",
        code(report.baseUrl),
        ` · ${fmtTime(report.timestamp)}`,
      ),
    ),
    h(
      "div",
      { class: "result-actions" },
      h("button", { class: "btn btn-sm", type: "button", onclick: actions.onRerun }, "再测一个"),
      copyBtn,
      h("button", { class: "btn btn-sm btn-danger", type: "button", onclick: actions.onDelete }, "删除记录"),
    ),
  );

  const cards: HTMLElement[] = [];
  if (report.runError) {
    cards.push(h("section", { class: "card alert-card" }, h("strong", {}, report.cancelled ? "已取消：" : "这次检测没有完成："), report.runError));
  }
  cards.push(
    h(
      "section",
      { class: "card note-card" },
      h("strong", {}, `${report.tierTitle}：`),
      def.tierMessage,
    ),
  );

  // Checks outside the chosen depth are summarised in one line, not listed.
  const notInMode = report.results.filter((r) => r.status === "skip" && r.details.skip_reason === "mode-excluded" && r.name !== "long_context");
  const rows = report.results
    .filter((r) => !notInMode.includes(r))
    .map((r) => {
      const b = badgeFor(r);
      return h(
        "li",
        { class: `check-${b.kind}` },
        h(
          "details",
          {},
          h(
            "summary",
            { class: "check-row" },
            h("span", { class: "check-icon" }, icon(b.kind)),
            h("span", {}, h("span", { class: "check-label" }, r.displayName), h("span", { class: "check-desc" }, describe(r, report.protocol))),
            h("span", { class: "check-status" }, r.status === "skip" ? null : h("span", { class: "num" }, String(Math.round(r.score))), b.text),
          ),
          h("div", { class: "check-detail" }, h("pre", {}, JSON.stringify(r.details, null, 2))),
        ),
      );
    });

  const ring = h(
    "div",
    { class: `score-ring score-${kind}` },
    h("div", { class: "score-inner" }, h("div", { class: "score-num" }, report.runError ? "—" : `${score}%`), h("div", { class: "score-caption" }, dil.headline)),
  );
  const resultCard = h(
    "section",
    { class: "result-card" },
    h("div", { class: "result-left" }, ring, h("p", { class: "muted small", style: "margin:0" }, "本机检测 · 结果只存在你的浏览器")),
    h(
      "div",
      {},
      h("ul", { class: "check-list" }, rows),
      notInMode.length
        ? h("p", { class: "muted small", style: "margin:10px 4px 0" }, `${modeLabel(report.mode)}深度未包含：${notInMode.map((r) => r.displayName).join("、")}。点击每项可查看原始字段。`)
        : h("p", { class: "muted small", style: "margin:10px 4px 0" }, "点击每项可查看原始字段。"),
    ),
  );

  const issues = h("section", { class: "card issues-card" }, h("h2", {}, "发现的问题"));
  if (dil.evidence.length) {
    for (const e of dil.evidence) {
      issues.append(
        h(
          "div",
          { class: `issue issue-${e.level}` },
          h("span", { class: "issue-tag" }, e.level === "critical" ? "严重" : "注意"),
          h("div", {}, h("strong", {}, e.title), e.body ? h("p", {}, e.body) : null),
        ),
      );
    }
    issues.append(h("p", { class: "muted small", style: "margin:12px 0 0" }, "「严重」表示背后很可能不是你买的那个模型，总评最高只能是「疑似 / 明显掺水」。"));
  } else {
    issues.append(h("p", { class: "muted", style: "margin:0" }, report.runError ? "检测没有完成，无法判断。" : "没有发现掺水迹象。"));
  }

  const p = report.performance;
  const metric = (label: string, value: string) => h("div", { class: "metric" }, h("div", { class: "metric-label" }, label), h("div", { class: "metric-value" }, value));
  const metrics = h(
    "section",
    { class: "metrics-row" },
    metric("首 TOKEN", p.ttftMs === null ? "—" : `${p.ttftMs.toLocaleString()}ms`),
    metric("总耗时", `${p.totalLatencyMs.toLocaleString()}ms`),
    metric("请求数", String(p.requestCount)),
    metric("输入 TOKENS", p.usage.inputTokens.toLocaleString()),
    metric("输出 TOKENS", p.usage.outputTokens.toLocaleString()),
  );

  const foot = h(
    "p",
    { class: "report-foot" },
    "API Key 只用于本次检测，记录里只保留打码后的 ",
    code(report.apiKeyMasked),
    "。检测记录只保存在这台电脑的浏览器里。",
  );

  return h("div", {}, head, cards, resultCard, issues, metrics, foot);
}
