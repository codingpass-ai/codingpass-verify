// Report page and the shared row/badge helpers.

import type { DetectionReport, DetectorResult } from "../core/types";
import { lang, tr } from "../i18n";
import { PROTOCOLS } from "../protocols";
import { assessDilution, type DilutionLevel } from "../run";
import { code, h, icon } from "./dom";

/** English names for detectors (stored reports carry the Chinese name). */
const DISPLAY_EN: Record<string, string> = {
  identity: "Identity",
  behavioral_signature: "Behavioral signature",
  thinking_signature: "Thinking signature",
  consistency: "Model consistency",
  model_consistency: "Model consistency",
  model_info: "Response shape",
  knowledge: "Knowledge",
  pdf: "PDF input",
  structured_output: "Structured output",
  function_calling: "Function calling",
  protocol: "Protocol compliance",
  integrity: "Stream integrity",
  token_usage: "Token usage",
  token_billing: "Token billing",
  message_id: "Message IDs",
  basic_request: "Basic request",
  long_context: "Long context",
  vendor_identity: "Self-reported identity",
  vendor_fingerprint: "Vendor fingerprint",
};

export function displayName(name: string, zh: string): string {
  return lang() === "en" ? (DISPLAY_EN[name] ?? zh) : zh;
}

const HELP: Record<string, [string, string]> = {
  identity: ["问「你是谁」，看是否自称 Claude / Anthropic", "Asks \"who are you\" and checks it says Claude / Anthropic"],
  behavioral_signature: ["Claude 典型的格式与拒答风格（弱信号）", "Claude's typical formatting and refusal style (weak signal)"],
  thinking_signature: ["thinking 的服务端签名，换了模型就给不出来", "Server-side signature on thinking; another model can't produce it"],
  consistency: ["响应 model 字段 + 同题多次输出是否稳定", "Response `model` field, and stable output across repeats"],
  model_consistency: ["响应 model 字段 + 同题多次输出是否稳定", "Response `model` field, and stable output across repeats"],
  model_info: ["响应 model 字段 + 同题多次输出是否稳定", "Response `model` field, and stable output across repeats"],
  knowledge: ["Anthropic 公司常识题", "Basic facts about Anthropic"],
  pdf: ["上传 PDF 能否读出里面的标识串", "Can it read a marker string from an uploaded PDF"],
  structured_output: ["强制工具调用 / JSON schema 是否生效", "Does a forced tool call / JSON schema work"],
  function_calling: ["强制 tool_choice 时是否返回规范的 tool_calls", "Well-formed tool_calls when tool_choice is forced"],
  protocol: ["响应字段是否符合官方规范，有无别家厂商的残留字段", "Response fields match the official spec, no other vendor's leftovers"],
  integrity: ["流式与非流式的结果、token 是否一致", "Stream and non-stream results and tokens agree"],
  token_usage: ["usage 计数是否自洽，有无虚报", "Usage counts are consistent, not inflated"],
  token_billing: ["usage 计数是否自洽，有无虚报", "Usage counts are consistent, not inflated"],
  message_id: ["msg_ / toolu_ 等 ID 前缀，model 是否为 Claude", "msg_ / toolu_ ID prefixes, and `model` is Claude"],
  basic_request: ["最简单的请求能否正常回答", "Does the simplest request get a proper answer"],
  long_context: ["大海捞针：上下文窗口有没有被截断", "Needle in a haystack: is the context window truncated"],
  vendor_identity: ["问「你是谁」，看是否自称该厂商的模型", "Asks \"who are you\" and checks it names the right vendor"],
  vendor_fingerprint: ["响应里有没有别家厂商 API 才有的字段", "Fields that only another vendor's API produces"],
};

/** Domestic checks that differ from the same-named Claude / OpenAI checks. */
const DOMESTIC_HELP: Record<string, [string, string]> = {
  model_consistency: ["每个响应的 model 字段是否就是请求的型号", "Every response's `model` field is the requested model"],
  function_calling: ["要求调用工具时是否返回规范的 tool_calls", "Well-formed tool_calls when asked to call a tool"],
  structured_output: ["JSON 模式（json_object）是否生效", "Does JSON mode (json_object) work"],
  integrity: ["流式与非流式的回答、结束原因是否一致", "Stream and non-stream answers and finish reasons agree"],
  token_usage: ["usage 是否自洽，输入 token 增量是否合理", "Usage is consistent, input-token delta is plausible"],
};

export function helpFor(protocol: string, name: string): string {
  const pair = (protocol === "domestic" ? DOMESTIC_HELP[name] : undefined) ?? HELP[name];
  return pair ? tr(pair[0], pair[1]) : "";
}

const SKIP_REASON: Record<string, [string, string]> = {
  "mode-excluded": ["当前检测深度不包含此项", "Not part of the chosen depth"],
  "model-excluded": ["该模型不支持此项（如不支持 thinking）", "Not supported by this model (e.g. no thinking)"],
  "no-observations": ["没有可观察的响应", "No responses to observe"],
  "no observations": ["没有可观察的响应", "No responses to observe"],
  "insufficient-token-usage": ["接口没返回足够的 usage，无法判断", "Not enough usage data returned to judge"],
  "missing-usage": ["接口没返回 usage，无法判断", "No usage data returned, can't judge"],
};

export type RowKind = "ok" | "warn" | "fail" | "muted";

export function badgeFor(r: DetectorResult): { text: string; kind: RowKind } {
  if (r.status === "pass") return { text: tr("通过", "Pass"), kind: "ok" };
  if (r.status === "skip") {
    if (r.name === "long_context") return r.details.opt_in ? { text: tr("无法判断", "Can't tell"), kind: "muted" } : { text: tr("未开启", "Off"), kind: "muted" };
    if (r.name === "token_usage" || r.name === "token_billing") return { text: tr("无法判断", "Can't tell"), kind: "muted" };
    return { text: tr("跳过", "Skipped"), kind: "muted" };
  }
  if (r.status === "error") return { text: tr("异常", "Error"), kind: "fail" };
  return r.score >= 70 ? { text: tr("警告", "Warning"), kind: "warn" } : { text: tr("未通过", "Fail"), kind: "fail" };
}

function describe(r: DetectorResult, protocol: string): string {
  const d = r.details;
  if (r.status === "skip") {
    const reason = String(d.skip_reason ?? d.reason ?? "");
    if (r.name === "long_context" && reason === "mode-excluded") {
      return tr("没有勾选长上下文检测（勾选后自动按完整深度检测）", "Long-context check not selected (selecting it runs at full depth)");
    }
    const pair = SKIP_REASON[reason];
    if (pair) return tr(pair[0], pair[1]);
    return lang() === "en" && /[一-龥]/.test(reason) ? helpFor(protocol, r.name) : reason;
  }
  if (r.error) return r.error.length > 200 ? r.error.slice(0, 200) + "…" : r.error;
  // The per-check verdict sentences are stored in Chinese; in English show what the check does.
  if (lang() === "en") return helpFor(protocol, r.name);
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
  return mode === "quick" ? tr("快速", "Quick") : mode === "standard" ? tr("标准", "Standard") : tr("完整", "Full");
}

const VENDOR_EN: Record<string, string> = { "智谱 GLM": "Zhipu GLM" };

/** "Claude" / "OpenAI" / "Gemini" / vendor name; "国产" → "Chinese models" in English. */
export function protocolLabel(protocol: string): string {
  return protocol === "domestic" ? tr("国产模型", "Chinese models") : PROTOCOLS[protocol as keyof typeof PROTOCOLS].label;
}

export function vendorLabel(label: string): string {
  return lang() === "en" ? (VENDOR_EN[label] ?? label) : label;
}

export function subjectLabel(r: DetectionReport): string {
  return r.vendorLabel ? vendorLabel(r.vendorLabel) : protocolLabel(r.protocol);
}

const SUMMARY_EN: Record<string, string> = { 优秀: "Excellent", 通过: "Passed", 基本合格: "Marginal", 未达标: "Failed" };

/** Run errors are stored in Chinese; translate the known ones. */
export function runErrorText(msg: string): string {
  if (lang() !== "en") return msg;
  if (msg.includes("取消")) return "Run cancelled; results are incomplete.";
  if (msg.includes("余额不足")) return "Invalid run: the upstream returned an out-of-credit or usage-limit error. Use a key with credit, or retry at a lower depth / with another model.";
  if (msg.includes("可用渠道")) return "Invalid run: the relay has no channel for this model, or doesn't support this model name. Pick a model the relay actually serves and retry.";
  return msg;
}

/** Tier box text, per protocol and language. */
export function tierText(protocol: string): { title: string; body: string } {
  switch (protocol) {
    case "anthropic":
      return {
        title: tr("签名级验证", "Signature-level check"),
        body: tr(
          "Claude 开启 thinking 时，响应里的 signature 由 Anthropic 服务端生成，换成别家模型的中转站给不出来。这一项通过时是最强的真伪信号。",
          "With thinking enabled, the signature in Claude's response is generated by Anthropic's servers; a relay running another model can't produce it. When this check passes it is the strongest authenticity signal.",
        ),
      };
    case "openai":
      return {
        title: tr("行为/协议级验证", "Behavior / protocol-level check"),
        body: tr(
          "本检测无法可靠区分高配模型真品与低配模型伪装。检测的是中转站接口是否符合 OpenAI Chat Completions 协议规范、能力是否完整、usage 字段是否符合官方响应形状。",
          "This check can't reliably tell a premium model from a cheaper one in disguise. It tests whether the relay follows the OpenAI Chat Completions spec, whether capabilities are intact, and whether usage matches the official response shape.",
        ),
      };
    case "gemini":
      return {
        title: tr("协议级验证", "Protocol-level check"),
        body: tr(
          "本检测验证 Gemini 中转站的 OpenAI 兼容协议实现是否完整，不提供加密级模型真伪证明。",
          "This check verifies the relay's OpenAI-compatible implementation for Gemini. It does not provide cryptographic proof of the model.",
        ),
      };
    default:
      return {
        title: tr("协议级验证", "Protocol-level check"),
        body: tr(
          "能查出换了别家模型、用量造假和接口不合规；不能可靠区分同一家的不同型号（例如 flash 冒充 pro）。它不提供加密级模型真伪证明。",
          "Catches another vendor's model behind the name, faked usage and non-compliant APIs; can't reliably tell models from the same vendor apart (e.g. flash served as pro). It does not provide cryptographic proof of the model.",
        ),
      };
  }
}

export interface ReportActions {
  onRerun: () => void;
  onDelete: () => void;
}

export function renderReport(report: DetectionReport, actions: ReportActions): HTMLElement {
  const dil = assessDilution(report);
  const kind = DILUTION_KIND[dil.level];
  const score = Math.round(report.totalScore);
  const tier = tierText(report.protocol);
  const summary = lang() === "en" ? (SUMMARY_EN[report.summary] ?? report.summary) : report.summary;

  const copyBtn = h("button", { class: "btn btn-sm", type: "button" }, tr("复制 JSON", "Copy JSON"));
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    copyBtn.textContent = tr("已复制", "Copied");
    setTimeout(() => (copyBtn.textContent = tr("复制 JSON", "Copy JSON")), 1500);
  });

  const head = h(
    "section",
    { class: "result-head" },
    h(
      "div",
      {},
      h(
        "h1",
        {},
        tr(`${hostOf(report.baseUrl)} ${subjectLabel(report)} 中转站检测报告`, `${hostOf(report.baseUrl)} ${subjectLabel(report)} relay report`),
        h("span", { class: "tag" }, `${protocolLabel(report.protocol)} · ${tier.title}`),
      ),
      h(
        "div",
        { class: "meta" },
        h("strong", {}, report.runError ? tr("检测无效", "Invalid run") : `${score}/100 · ${summary}`),
        tr(" · 模型 ", " · model "),
        code(report.targetModel),
        report.officialModel ? tr(`（官方型号 ${report.officialModel}）`, ` (official: ${report.officialModel})`) : null,
        tr(" · 模式 ", " · depth "),
        code(modeLabel(report.mode)),
        tr(" · 中转站 ", " · relay "),
        code(report.baseUrl),
        ` · ${fmtTime(report.timestamp)}`,
      ),
    ),
    h(
      "div",
      { class: "result-actions" },
      h("button", { class: "btn btn-sm", type: "button", onclick: actions.onRerun }, tr("再测一个", "Run again")),
      copyBtn,
      h("button", { class: "btn btn-sm btn-danger", type: "button", onclick: actions.onDelete }, tr("删除记录", "Delete")),
    ),
  );

  const cards: HTMLElement[] = [];
  if (report.runError) {
    cards.push(
      h(
        "section",
        { class: "card alert-card" },
        h("strong", {}, report.cancelled ? tr("已取消：", "Cancelled: ") : tr("这次检测没有完成：", "This run did not complete: ")),
        runErrorText(report.runError),
      ),
    );
  }
  cards.push(h("section", { class: "card note-card" }, h("strong", {}, `${tier.title}${tr("：", ": ")}`), tier.body));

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
            h("span", {}, h("span", { class: "check-label" }, displayName(r.name, r.displayName)), h("span", { class: "check-desc" }, describe(r, report.protocol))),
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
  const names = notInMode.map((r) => displayName(r.name, r.displayName)).join(tr("、", ", "));
  const resultCard = h(
    "section",
    { class: "result-card" },
    h("div", { class: "result-left" }, ring, h("p", { class: "muted small", style: "margin:0" }, tr("本机检测 · 结果只存在你的浏览器", "Checked locally · results stay in your browser"))),
    h(
      "div",
      {},
      h("ul", { class: "check-list" }, rows),
      h(
        "p",
        { class: "muted small", style: "margin:10px 4px 0" },
        notInMode.length
          ? tr(`${modeLabel(report.mode)}深度未包含：${names}。点击每项可查看原始字段。`, `Not part of ${modeLabel(report.mode).toLowerCase()} depth: ${names}. Click any check to see the raw fields.`)
          : tr("点击每项可查看原始字段。", "Click any check to see the raw fields."),
      ),
    ),
  );

  const issues = h("section", { class: "card issues-card" }, h("h2", {}, tr("发现的问题", "Problems found")));
  if (dil.evidence.length) {
    for (const e of dil.evidence) {
      issues.append(
        h(
          "div",
          { class: `issue issue-${e.level}` },
          h("span", { class: "issue-tag" }, e.level === "critical" ? tr("严重", "Critical") : tr("注意", "Note")),
          h("div", {}, h("strong", {}, e.title), e.body ? h("p", {}, e.body) : null),
        ),
      );
    }
    issues.append(
      h(
        "p",
        { class: "muted small", style: "margin:12px 0 0" },
        tr(
          "「严重」表示背后很可能不是你买的那个模型，总评最高只能是「疑似 / 明显掺水」。",
          "\"Critical\" means the backend is most likely not the model you paid for; the verdict can then be at best \"suspected\" or \"clearly diluted\".",
        ),
      ),
    );
  } else {
    issues.append(
      h("p", { class: "muted", style: "margin:0" }, report.runError ? tr("检测没有完成，无法判断。", "The run did not complete, so there is no verdict.") : tr("没有发现掺水迹象。", "No signs of dilution.")),
    );
  }

  const p = report.performance;
  const metric = (label: string, value: string) => h("div", { class: "metric" }, h("div", { class: "metric-label" }, label), h("div", { class: "metric-value" }, value));
  const metrics = h(
    "section",
    { class: "metrics-row" },
    metric(tr("首 TOKEN", "FIRST TOKEN"), p.ttftMs === null ? "—" : `${p.ttftMs.toLocaleString()}ms`),
    metric(tr("总耗时", "TOTAL TIME"), `${p.totalLatencyMs.toLocaleString()}ms`),
    metric(tr("请求数", "REQUESTS"), String(p.requestCount)),
    metric(tr("输入 TOKENS", "INPUT TOKENS"), p.usage.inputTokens.toLocaleString()),
    metric(tr("输出 TOKENS", "OUTPUT TOKENS"), p.usage.outputTokens.toLocaleString()),
  );

  const foot = h(
    "p",
    { class: "report-foot" },
    tr("API Key 只用于本次检测，记录里只保留打码后的 ", "The API key was used only for this run; the record keeps only the masked "),
    code(report.apiKeyMasked),
    tr("。检测记录只保存在这台电脑的浏览器里。", ". Records are stored only in this computer's browser."),
  );

  return h("div", {}, head, cards, resultCard, issues, metrics, foot);
}
