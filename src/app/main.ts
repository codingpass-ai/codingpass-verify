// Full-tab app: four detection pages (Claude / OpenAI / Gemini / 国产模型),
// a running view, report pages and local history. Hash routing:
//   #claude #openai #gemini #domestic   detection forms
//   #running                            the detection in progress
//   #r/<id>                             a saved report
//   #history                            all saved reports

import type { ProgressEvent } from "../core/runner";
import type { DetectionReport, DetectorResult, Mode, Protocol } from "../core/types";
import { STANDARD_TIERS, estimateCostUsd, hasKnownContextLimit, hasKnownRate, modelContextLimit, tiersForModel } from "../core/longContext";
import { listModels, preflight } from "../probe";
import { PROTOCOLS, protocolFromModel } from "../protocols";
import { VENDORS, vendorById, vendorFromModel } from "../protocols/domestic/vendors";
import { assessDilution, runDetection, type RunInput } from "../run";
import { combo } from "./combo";
import { CONTENT, type Feature, type PageContent, type UpdateNotice } from "./content";
import { code, h, icon } from "./dom";
import { addReport, clearHistory, deleteReport, getReport, listHistory, loadSettings, saveSettings } from "./history";
import { DILUTION_KIND, badgeFor, fmtTime, helpFor, hostOf, modeLabel, renderReport, subjectLabel } from "./report";

const view = document.getElementById("view")!;
const navRunning = document.getElementById("nav-running")!;

const ROUTE_OF: Record<Protocol, string> = { anthropic: "claude", openai: "openai", gemini: "gemini", domestic: "domestic" };
const PROTOCOL_OF: Record<string, Protocol> = { claude: "anthropic", openai: "openai", gemini: "gemini", domestic: "domestic" };
const hasChrome = typeof chrome !== "undefined" && !!chrome.permissions;

// ---------------------------------------------------------------- page copy

interface PageCopy {
  baseHint: Array<Node | string>;
  basePlaceholder: string;
  checksNote: string;
}

const strong = (s: string) => h("strong", {}, s);

const COPY: Record<Protocol, PageCopy> = {
  anthropic: {
    baseHint: ["中转站根 URL，插件会向其 ", code("/v1/messages"), " 发送测试请求。"],
    basePlaceholder: "https://api.example.com",
    checksNote: "Opus 4.7 以后的模型会自动去掉不支持的参数；Opus 5.5 / Fable 这类无法关闭思考的模型，会跳过看输出 token 数的检查。",
  },
  openai: {
    baseHint: ["OpenAI 兼容根 URL，可填 ", code("https://api.example.com"), " 或 ", code("https://api.example.com/v1"), "。"],
    basePlaceholder: "https://api.example.com/v1",
    checksNote: "GPT-6 系列的函数调用会自动改走 Responses API；模型不支持 temperature 时自动去掉重试。",
  },
  gemini: {
    baseHint: ["Google 官方填 ", code("https://generativelanguage.googleapis.com/v1beta/openai"), "，中转站通常是 ", code("/v1"), "。"],
    basePlaceholder: "https://api.example.com/v1",
    checksNote: "Gemini 3 / 4 默认会思考，各项都留足了 token 预算。",
  },
  domestic: {
    baseHint: [],
    basePlaceholder: "https://api.example.com/v1",
    checksNote: "不支持 temperature=0 的厂商一律不传 temperature；会思考的模型留足 token 预算。需要官方 Key 的「官方基线 Token 比对」不做。",
  },
};

// ---------------------------------------------------------------- form state

interface FormState {
  baseUrl: string;
  rememberKey: boolean;
  apiKey: string;
  models: Partial<Record<Protocol, string>>;
  modes: Partial<Record<Protocol, Mode>>;
  vendor: string;
  official: Record<string, string>;
  relayModel: string;
}

let form: FormState = {
  baseUrl: "",
  rememberKey: false,
  apiKey: "",
  models: {},
  modes: {},
  vendor: "deepseek",
  official: {},
  relayModel: "",
};
/** Key typed this session (kept in memory even when not remembered). */
let sessionKey = "";

async function persist(): Promise<void> {
  await saveSettings("form", { ...form, apiKey: form.rememberKey ? sessionKey : "" });
}

// ---------------------------------------------------------------- running state

interface RunState {
  input: RunInput;
  ctrl: AbortController;
  started: number;
  plan: Array<{ name: string; displayName: string; kind: "active" | "passive" }>;
  done: Map<string, DetectorResult>;
  startedNames: Set<string>;
  requests: number;
  phase: "preflight" | "running";
}
let run: RunState | null = null;

// ---------------------------------------------------------------- routing

function route(): void {
  const hash = location.hash.replace(/^#/, "") || "claude";
  for (const a of document.querySelectorAll<HTMLAnchorElement>("#nav a")) {
    const r = a.dataset.route!;
    a.classList.toggle("active", r === "history" ? hash === "history" : PROTOCOL_OF[hash] === r);
  }
  navRunning.hidden = !run || hash === "running";
  window.scrollTo(0, 0);
  if (hash === "history") void showHistoryPage();
  else if (hash === "running") showRunning();
  else if (hash.startsWith("r/")) void showReport(hash.slice(2));
  else void showForm(PROTOCOL_OF[hash] ?? "anthropic");
}

function go(hash: string): void {
  if (location.hash === `#${hash}`) route();
  else location.hash = hash;
}

// ---------------------------------------------------------------- form page

function depthOptions(p: Protocol): HTMLOptionElement[] {
  const def = PROTOCOLS[p];
  const n = (m: Mode) => [...def.modeDetectors[m]].filter((x) => x !== "long_context").length;
  const opts: Array<[Mode, string]> =
    p === "domestic"
      ? [
          ["quick", `快速（约 15 秒，${n("quick")} 项）`],
          ["standard", `标准（约 1–4 分钟，${n("standard")} 项）`],
        ]
      : [
          ["quick", `快速（约 15–30 秒，${n("quick")} 项）`],
          ["standard", `标准（约 30–75 秒，${n("standard")} 项）`],
          ["full", `完整（约 45–120 秒，全 ${n("full")} 项常规检测）`],
        ];
  return opts.map(([v, t]) => h("option", { value: v }, t));
}

async function showForm(p: Protocol): Promise<void> {
  const def = PROTOCOLS[p];
  const copy = COPY[p];

  const baseUrl = h("input", { type: "url", id: "base_url", required: true, placeholder: copy.basePlaceholder, value: form.baseUrl, spellcheck: "false" });
  const apiKey = h("input", { type: "password", id: "api_key", required: true, placeholder: "sk-...", value: sessionKey, spellcheck: "false" });
  const remember = h("input", { type: "checkbox", checked: form.rememberKey });
  const mode = h("select", { id: "mode" }, depthOptions(p));
  mode.value = form.modes[p] ?? "standard";
  if (!mode.value) mode.value = "standard";
  const errorBox = h("div", { class: "form-error", hidden: true });
  const submit = h("button", { type: "submit", class: "btn btn-primary" }, "开始检测");

  // --- model fields (domestic: vendor + official model + optional relay name)
  let modelBlock: HTMLElement;
  let readModel: () => { model: string; vendor?: string; officialModel?: string };
  let baseHintEl: HTMLElement;
  const modelHint = h("p", { class: "hint" }, CONTENT[p].modelHint ?? "");

  if (p === "domestic") {
    const vendor = h("select", { id: "vendor" }, VENDORS.map((v) => h("option", { value: v.id }, v.label)));
    vendor.value = vendorById(form.vendor)?.id ?? "deepseek";
    const official = h("select", { id: "official" });
    const relayModel = h("input", { type: "text", id: "relay_model", placeholder: "留空就用上面型号的官方名", value: form.relayModel, spellcheck: "false" });
    baseHintEl = h("p", { class: "hint" });
    const fillOfficial = () => {
      const v = vendorById(vendor.value)!;
      official.replaceChildren(...v.models.map((m) => h("option", { value: m }, m)));
      official.value = form.official[v.id] && v.models.includes(form.official[v.id]) ? form.official[v.id] : v.models[0];
      baseHintEl.replaceChildren("填到 ", code("/chat/completions"), " 的上一级，中转站通常是 ", code("/v1"), "。官方地址是 ", code(v.officialBaseUrl), "。");
    };
    fillOfficial();
    vendor.addEventListener("change", () => {
      form.vendor = vendor.value;
      fillOfficial();
      void persist();
    });
    official.addEventListener("change", () => {
      form.official[vendor.value] = official.value;
      void persist();
    });
    relayModel.addEventListener("change", () => {
      form.relayModel = relayModel.value.trim();
      void persist();
    });
    modelBlock = h(
      "div",
      {},
      h(
        "div",
        { class: "field-row" },
        h("div", { class: "field" }, h("label", { for: "vendor" }, "厂商"), vendor),
        h("div", { class: "field" }, h("label", { for: "official" }, "型号"), official),
      ),
      h(
        "div",
        { class: "field", id: "relay-model-field" },
        h("label", { for: "relay_model" }, "该站的模型名（选填）"),
        relayModel,
        h(
          "p",
          { class: "hint" },
          "中转站给这个型号起了别的名字时填在这里，例如 ",
          code("deepseek-v4.1-flash"),
          " 或站长自己的路由名。请求按这个名字发，评判仍按上面选的官方型号。",
        ),
      ),
    );
    readModel = () => ({
      model: relayModel.value.trim() || official.value,
      vendor: vendor.value,
      officialModel: official.value,
    });
  } else {
    baseHintEl = h("p", { class: "hint" }, copy.baseHint);
    const onModelChange = (v: string) => {
      view.dispatchEvent(new CustomEvent("model-change", { detail: v }));
      if (form.models[p] === v) return;
      form.models[p] = v;
      void persist();
      const other = protocolFromModel(v);
      if (other && other !== p) setHint(modelHint, `这看起来是 ${PROTOCOLS[other].label} 的模型，要检测它请切到「${other === "domestic" ? "国产模型" : PROTOCOLS[other].label}」页。`, "err");
      else if (modelHint.classList.contains("err")) setHint(modelHint, "");
    };
    const box = combo({
      id: "model",
      value: form.models[p] ?? def.modelChoices[0],
      placeholder: def.modelChoices[0],
      groups: [{ label: "推荐模型", items: def.modelChoices }],
      onChange: onModelChange,
    });
    const model = box.input;
    const fetchBtn = h("button", { type: "button", class: "link-btn" }, "从中转站获取模型列表");
    fetchBtn.addEventListener("click", async () => {
      const base = baseUrl.value.trim();
      const key = apiKey.value.trim();
      if (!validUrl(base) || !key) return setHint(modelHint, "先填写中转站接口地址和 API 密钥", "err");
      const granted = requestHostPermission(base);
      fetchBtn.disabled = true;
      setHint(modelHint, "正在获取模型列表…");
      try {
        if (!(await granted)) return setHint(modelHint, "没有授予访问该站点的权限", "err");
        const r = await listModels(base, key);
        if (!r.ok || !r.supported) return setHint(modelHint, r.error ?? "该站不提供模型列表", r.ok ? "" : "err");
        const mine = r.byProtocol[p];
        box.setGroups([
          ...(mine.length ? [{ label: `该站可用（${mine.length}）`, items: mine }] : []),
          { label: "推荐模型", items: def.modelChoices },
        ]);
        let text = `该站共 ${r.all.length} 个模型，其中 ${def.label} ${mine.length} 个，已列在下拉框最上面。`;
        const others = (["anthropic", "openai", "gemini", "domestic"] as Protocol[]).filter((x) => x !== p && r.byProtocol[x].length);
        if (!mine.length && others.length) text += ` 这把 Key 能用的是 ${others.map((x) => `${PROTOCOLS[x].label} ${r.byProtocol[x].length} 个`).join("、")}。`;
        setHint(modelHint, text, mine.length ? "ok" : "");
      } finally {
        fetchBtn.disabled = false;
      }
    });
    modelBlock = h(
      "div",
      { class: "field-row" },
      h(
        "div",
        { class: "field" },
        h("div", { class: "label-row" }, h("label", { for: "model" }, "目标模型"), fetchBtn),
        box.el,
        modelHint,
      ),
      h("div", { class: "field" }, h("label", { for: "mode" }, "检测深度"), mode),
    );
    readModel = () => ({ model: model.value.trim() });
  }

  // --- long context (Claude / OpenAI)
  const lcStd = h("input", { type: "checkbox", id: "lc_std" });
  const lcExt = h("input", { type: "checkbox", id: "lc_ext" });
  lcExt.addEventListener("change", () => {
    if (lcExt.checked) lcStd.checked = false;
  });
  lcStd.addEventListener("change", () => {
    if (lcStd.checked) lcExt.checked = false;
  });
  const lcStdHint = h("span", { class: "checkbox-hint" });
  const lcExtHint = h("span", { class: "checkbox-hint" });
  const updateLcHints = (modelName: string) => {
    const lc = longContextPlan(modelName);
    lcStdHint.replaceChildren(
      `额外发 ${lc.standardTiers.map(k).join(" → ")} tokens 探针，验证中转站是否真实兑现宣传的 context window（识别截断 / 路由到小窗口模型），任一档失败立即停。安全拒绝或上游限流会显示「无法判断」，不会被算成中转站造假。`,
      lc.skippedStandard.length && lc.knownCtx ? `当前模型上限 ${k(lc.ctx)}，${lc.skippedStandard.map(k).join("、")} 档会跳过。` : "",
      strong(` 当前模型${lc.standardTiers.length === 3 ? "三" : "两"}档输入成本估算约 ${usd(lc.standardCost)}；实际费用由你的 API Key 支付。`),
      lc.knownCtx ? "" : "（没有收录该模型的上下文上限，按 128k 保守估计，所以 200k 档会跳过；想测更大窗口请用极限检测。）",
      lc.knownRate ? "" : "（没有收录该模型的单价，按 $1 / 百万 token 估算。）",
    );
    lcExtHint.replaceChildren(
      `按模型上限等比探测（当前模型上限 ${k(lc.ctx)}${lc.knownCtx ? "" : "，未收录，按保守值"}，会真实测试 ${lc.extremeTiers.map(k).join(" → ")}），能抓「宣传 1M 实际只给 200k」这类高端中转站欺诈，标准档测不到。耗时可达 15 分钟。`,
      strong(` 当前模型极限档输入成本估算约 ${usd(lc.extremeCost)}，由你的 API Key 支付。`),
    );
  };
  if (def.supportsLongContext) {
    updateLcHints(readModel().model);
    view.addEventListener("model-change", ((e: CustomEvent<string>) => updateLcHints(e.detail)) as EventListener);
  }
  const lcBlock = def.supportsLongContext
    ? [
        h(
          "div",
          { class: "field-checkbox" },
          lcStd,
          h(
            "label",
            { for: "lc_std" },
            strong("深度检测：长上下文真实性"),
            lcStdHint,
          ),
        ),
        h(
          "div",
          { class: "field-checkbox" },
          lcExt,
          h(
            "label",
            { for: "lc_ext" },
            strong("极限检测：模型完整 context"),
            lcExtHint,
          ),
        ),
      ]
    : [];

  const formEl = h(
    "form",
    { autocomplete: "off" },
    p === "domestic" ? modelBlock : null,
    h("div", { class: "field" }, h("label", { for: "base_url" }, "中转站接口地址"), baseUrl, baseHintEl),
    h(
      "div",
      { class: "field" },
      h("label", { for: "api_key" }, "API 密钥"),
      apiKey,
      h("label", { class: "inline-check" }, remember, "记住 Key（只保存在这台电脑的浏览器里）"),
    ),
    p === "domestic" ? h("div", { class: "field" }, h("label", { for: "mode" }, "检测深度"), mode) : modelBlock,
    lcBlock,
    submit,
    errorBox,
  );

  baseUrl.addEventListener("change", () => {
    form.baseUrl = baseUrl.value.trim();
    void persist();
  });
  apiKey.addEventListener("input", () => {
    sessionKey = apiKey.value.trim();
    if (form.rememberKey) void persist();
  });
  remember.addEventListener("change", () => {
    form.rememberKey = remember.checked;
    void persist();
  });
  mode.addEventListener("change", () => {
    form.modes[p] = mode.value as Mode;
    void persist();
  });

  formEl.addEventListener("submit", (ev) => {
    ev.preventDefault();
    errorBox.hidden = true;
    if (run) return showError(errorBox, "已有一个检测在进行中", ["等它结束，或到「检测进行中」页停止它。"]);
    const m = readModel();
    const input: RunInput = {
      protocol: p,
      baseUrl: baseUrl.value.trim(),
      apiKey: apiKey.value.trim(),
      model: m.model,
      vendor: m.vendor,
      officialModel: m.officialModel,
      mode: mode.value as Mode,
      longContext: lcExt.checked ? "extreme" : lcStd.checked ? "standard" : "off",
    };
    if (!validUrl(input.baseUrl)) return showError(errorBox, "中转站接口地址不对", ["需要以 http:// 或 https:// 开头。"]);
    if (input.apiKey.length < 8) return showError(errorBox, "API 密钥看起来不完整", []);
    if (!input.model) return showError(errorBox, "请填写目标模型", []);
    // Must be called synchronously inside the submit handler (user gesture).
    const granted = requestHostPermission(input.baseUrl);
    void startRun(input, granted, false, errorBox, submit);
  });

  const content = CONTENT[p];
  const formCard = h("section", { class: "card form-card", id: "detect-form" }, formEl);
  const checks = def.display.filter(([n]) => n !== "long_context" || def.supportsLongContext);
  const history = await historyCard(p, 10);
  // Re-check: the user may have navigated away while history was loading.
  if (PROTOCOL_OF[location.hash.replace(/^#/, "") || "claude"] !== p) return;
  const sections: Array<HTMLElement | null> = [
    h("section", { class: "hero" }, h("h1", {}, content.title), h("p", { class: "hero-sub answer-capsule" }, content.capsule)),
    privacyBanner(),
    content.notice ? updateNotice(p, content.notice) : null,
    content.tier ? h("section", { class: "card note-card" }, h("strong", {}, `${content.tier.title}：`), content.tier.body) : null,
    formCard,
    content.features ? featuresRow(content.features) : null,
    content.faq ? faqSection(content.faq) : null,
    p === "domestic"
      ? h(
          "section",
          { class: "card" },
          h("h2", {}, "检测哪些项"),
          h(
            "ul",
            { class: "checks-grid" },
            checks.map(([n, label]) => h("li", {}, label, h("span", { class: "muted small" }, ` — ${helpFor(p, n)}`))),
          ),
          h("p", { class: "muted small", style: "margin:0" }, copy.checksNote),
        )
      : null,
    history,
  ];
  view.replaceChildren(...sections.filter((x): x is HTMLElement => x !== null));
}

/** "新模型支持" banner; the button pre-fills the model and jumps to the form. */
function updateNotice(p: Protocol, n: UpdateNotice): HTMLElement {
  const go = h("button", { type: "button", class: "btn btn-primary" }, n.cta);
  go.addEventListener("click", async () => {
    form.models[p] = n.model;
    void persist();
    await showForm(p);
    const card = document.getElementById("detect-form");
    card?.scrollIntoView({ behavior: "smooth", block: "start" });
    document.getElementById("base_url")?.focus({ preventScroll: true });
  });
  return h(
    "section",
    { class: "product-update-notice", "aria-label": "新模型支持" },
    h(
      "div",
      { class: "product-update-copy" },
      h("div", { class: "product-update-kicker" }, h("span", { class: "product-update-dot" }), h("span", {}, "新模型支持")),
      h("h2", {}, n.title),
      h("p", {}, n.body),
    ),
    h(
      "div",
      { class: "product-update-side" },
      h("div", { class: "product-update-actions" }, go, h("a", { class: "product-update-link", href: "#history" }, "查看检测历史 →")),
    ),
  );
}

function featuresRow(items: Feature[]): HTMLElement {
  return h(
    "section",
    { class: "features" },
    items.map((f) => h("div", { class: "feature" }, h("h3", {}, f.title), h("p", {}, f.body))),
  );
}

function faqSection(faq: NonNullable<PageContent["faq"]>): HTMLElement {
  const sec = h("section", { class: "faq", id: "faq", "data-mode": faq.toggle ? "layperson" : null });
  const header = h("div", { class: "faq-header" }, h("h2", {}, "常见问题（精选）"));
  if (faq.toggle) {
    const btn = (mode: string, label: string) => {
      const el = h("button", { type: "button", class: `faq-mode-btn${mode === "layperson" ? " faq-mode-active" : ""}`, "data-faq-mode": mode }, label);
      el.addEventListener("click", () => {
        sec.setAttribute("data-mode", mode);
        for (const x of header.querySelectorAll(".faq-mode-btn")) x.classList.toggle("faq-mode-active", x === el);
      });
      return el;
    };
    header.append(h("div", { class: "faq-mode-toggle", role: "tablist", "aria-label": "选择回答风格" }, btn("layperson", "通俗解释"), btn("developer", "开发者技术")));
  }
  sec.append(header);
  faq.items.forEach((item, i) => {
    const body = h("div", { class: "faq-body" });
    for (const para of item.a) body.append(h("p", faq.toggle && item.dev ? { "data-mode": "layperson" } : {}, para));
    if (faq.toggle && item.dev) for (const para of item.dev) body.append(h("p", { "data-mode": "developer" }, para));
    sec.append(h("details", { class: "faq-item", open: i === 0 }, h("summary", {}, h("span", {}, item.q)), body));
  });
  if (faq.more) sec.append(h("p", { class: "faq-more" }, faq.more));
  return sec;
}

const k = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1000)}k`);
const usd = (v: number) => (v < 0.01 ? "不到 $0.01" : `$${v.toFixed(2)}`);

/** Tiers and input-cost estimate for the long-context probes of a model. */
function longContextPlan(model: string) {
  const ctx = modelContextLimit(model);
  const standardTiers = STANDARD_TIERS.filter((t) => t <= ctx);
  const skippedStandard = STANDARD_TIERS.filter((t) => t > ctx);
  const extremeTiers = tiersForModel(ctx);
  const cost = (tiers: readonly number[]) => tiers.reduce((a, t) => a + estimateCostUsd(t, model), 0);
  return {
    ctx,
    standardTiers,
    skippedStandard,
    extremeTiers,
    standardCost: cost(standardTiers),
    extremeCost: cost(extremeTiers),
    knownRate: hasKnownRate(model),
    knownCtx: hasKnownContextLimit(model),
  };
}

/** Shown at the top of every detection page: where the key goes. */
function privacyBanner(): HTMLElement {
  return h(
    "section",
    { class: "privacy-banner" },
    h("span", {
      class: "privacy-icon",
      html: '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></svg>',
    }),
    h(
      "div",
      {},
      h("strong", {}, "API Key 只用于本次检测，请求直接从你的浏览器发到中转站，不经过任何第三方服务器。"),
      h("p", {}, "检测记录只保存在这台电脑的浏览器里；Key 不会保存，除非你勾选「记住 Key」。"),
    ),
  );
}

function setHint(el: HTMLElement, text: string, cls = ""): void {
  el.textContent = text;
  el.className = `hint ${cls}`.trim();
}

function showError(box: HTMLElement, title: string, body: Array<Node | string>, actions: HTMLElement[] = []): void {
  box.replaceChildren(
    h(
      "div",
      {},
      h("div", { class: "form-error-title" }, title),
      body.length ? h("div", { class: "form-error-body" }, body) : null,
      actions.length ? h("div", { class: "form-error-actions" }, actions) : null,
    ),
  );
  box.hidden = false;
}

function validUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** Ask for access to just this relay's origin. Must run inside a user gesture. */
function requestHostPermission(baseUrl: string): Promise<boolean> {
  if (!hasChrome) return Promise.resolve(true);
  try {
    return chrome.permissions.request({ origins: [`${new URL(baseUrl).origin}/*`] });
  } catch {
    return Promise.resolve(false);
  }
}

// ---------------------------------------------------------------- running

async function startRun(input: RunInput, granted: Promise<boolean>, force: boolean, errorBox: HTMLElement, submit: HTMLButtonElement): Promise<void> {
  if (!(await granted)) return showError(errorBox, "需要授予访问该中转站的权限", ["插件只申请你填写的这一个站点。"]);
  form.baseUrl = input.baseUrl;
  sessionKey = input.apiKey;
  void persist();

  const ctrl = new AbortController();
  run = { input, ctrl, started: performance.now(), plan: [], done: new Map(), startedNames: new Set(), requests: 0, phase: "preflight" };
  if (!force) {
    submit.disabled = true;
    submit.textContent = "预检中：确认模型可用…";
    let err: string | null;
    try {
      err = await preflight(input.protocol, input.baseUrl, input.apiKey, input.model, ctrl.signal, input.vendor);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    submit.disabled = false;
    submit.textContent = "开始检测";
    if (err) {
      run = null;
      const again = h("button", { type: "button", class: "btn btn-sm" }, "仍然检测");
      again.addEventListener("click", () => void startRun(input, Promise.resolve(true), true, errorBox, submit));
      return showError(errorBox, `模型 ${input.model} 在该中转站上请求失败`, [err], [again]);
    }
  }
  run.phase = "running";
  run.started = performance.now();
  go("running");

  const onProgress = (e: ProgressEvent) => {
    if (!run) return;
    if (e.type === "plan") run.plan = e.names;
    else if (e.type === "start") run.startedNames.add(e.name);
    else if (e.type === "done") run.done.set(e.result.name, e.result);
    else if (e.type === "requests") run.requests = e.count;
    if (location.hash === "#running") renderRunning();
  };

  let report: DetectionReport;
  try {
    report = await runDetection(input, ctrl.signal, onProgress);
  } catch (e) {
    run = null;
    navRunning.hidden = true;
    go(ROUTE_OF[input.protocol]);
    // Form re-renders on navigation; show the error on the fresh form.
    setTimeout(() => {
      const box = view.querySelector<HTMLElement>(".form-error");
      if (box) showError(box, "检测出错", [e instanceof Error ? e.message : String(e)]);
    }, 50);
    return;
  }
  run = null;
  navRunning.hidden = true;
  if (report.cancelled) {
    go(ROUTE_OF[input.protocol]);
    return;
  }
  await addReport(report);
  go(`r/${report.id}`);
}

let runningTimer: ReturnType<typeof setInterval> | undefined;

function showRunning(): void {
  clearInterval(runningTimer);
  if (!run) {
    view.replaceChildren(h("section", { class: "card running-card" }, h("div", { class: "running-top" }, h("h2", {}, "当前没有进行中的检测"), h("p", {}, h("a", { href: "#history" }, "查看检测历史 →")))));
    return;
  }
  renderRunning();
  runningTimer = setInterval(() => {
    if (location.hash !== "#running" || !run) return clearInterval(runningTimer);
    const meta = view.querySelector(".running-meta");
    if (meta) meta.textContent = runningMeta();
  }, 500);
}

function runningMeta(): string {
  if (!run) return "";
  return `已发 ${run.requests} 个请求 · 已用 ${((performance.now() - run.started) / 1000).toFixed(0)} 秒`;
}

function renderRunning(): void {
  if (!run) return;
  const r = run;
  const stop = h("button", { type: "button", class: "btn btn-danger" }, "停止检测");
  stop.addEventListener("click", () => {
    stop.disabled = true;
    stop.textContent = "正在停止…";
    r.ctrl.abort();
  });
  const rows = r.plan.map((d) => {
    const done = r.done.get(d.name);
    const b = done ? badgeFor(done) : null;
    const state = done ? icon(b!.kind) : r.startedNames.has(d.name) ? icon("spin") : icon("muted");
    const status = done ? b!.text : d.kind === "passive" ? "随其他请求观察" : r.startedNames.has(d.name) ? "检测中" : "等待";
    return h(
      "li",
      { class: `check-${b ? b.kind : "muted"}` },
      h(
        "div",
        { class: "check-row" },
        h("span", { class: "check-icon" }, state),
        h("span", {}, h("span", { class: "check-label" }, d.displayName), h("span", { class: "check-desc" }, helpFor(r.input.protocol, d.name))),
        h("span", { class: "check-status" }, status),
      ),
    );
  });
  const label = r.input.protocol === "domestic" ? vendorById(r.input.vendor)?.label ?? "国产" : PROTOCOLS[r.input.protocol].label;
  view.replaceChildren(
    h(
      "section",
      { class: "card running-card" },
      h(
        "div",
        { class: "running-top" },
        h("div", { class: "spinner" }),
        h("h2", {}, r.phase === "preflight" ? "预检中…" : "正在检测中…"),
        h("p", { class: "muted", style: "margin:0" }, `${label} · 模型 `, code(r.input.model), " · 深度 ", code(modeLabel(r.input.mode)), " · 中转站 ", code(r.input.baseUrl)),
        h("p", { class: "muted small running-meta" }, runningMeta()),
      ),
      h("ul", { class: "check-list" }, rows),
      h("div", { class: "running-actions" }, stop),
      h("p", { class: "muted small", style: "text-align:center;margin:12px 0 0" }, "可以切到别的页面，检测会继续在这个标签页里跑；关闭标签页会中断检测。"),
    ),
  );
}

// ---------------------------------------------------------------- report

async function showReport(id: string): Promise<void> {
  const report = await getReport(id);
  if (!report) {
    view.replaceChildren(h("section", { class: "card" }, h("h2", {}, "找不到这条记录"), h("p", {}, "可能已经被删除。", h("a", { href: "#history" }, "查看检测历史 →"))));
    return;
  }
  view.replaceChildren(
    renderReport(report, {
      onRerun: () => {
        form.baseUrl = report.baseUrl;
        if (report.protocol === "domestic") {
          const v = vendorFromModel(report.officialModel ?? report.targetModel);
          if (v) form.vendor = v.id;
          if (report.officialModel) {
            form.official[form.vendor] = report.officialModel;
            form.relayModel = report.targetModel;
          } else {
            form.official[form.vendor] = report.targetModel;
            form.relayModel = "";
          }
        } else {
          form.models[report.protocol] = report.targetModel;
        }
        form.modes[report.protocol] = report.mode;
        void persist();
        go(ROUTE_OF[report.protocol]);
      },
      onDelete: async () => {
        if (!confirm("删除这条检测记录？")) return;
        await deleteReport(report.id);
        go("history");
      },
    }),
  );
}

// ---------------------------------------------------------------- history

function resultCell(r: DetectionReport): HTMLElement {
  if (r.runError) return h("td", { class: "res-fail" }, r.cancelled ? "已取消" : "检测无效");
  const d = assessDilution(r);
  const cls = { ok: "res-ok", warn: "res-warn", fail: "res-fail", muted: "res-muted" }[DILUTION_KIND[d.level]];
  return h("td", { class: cls }, `${Math.round(r.totalScore)} 分 · ${d.headline}`);
}

function historyTable(items: DetectionReport[], showProtocol: boolean, onChange: () => void): HTMLElement {
  if (!items.length) return h("p", { class: "empty" }, "还没有检测记录。");
  const rows = items.map((r) => {
    const del = h("button", { type: "button", class: "del-btn", title: "删除这条记录" }, "删除");
    del.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm("删除这条检测记录？")) return;
      await deleteReport(r.id);
      onChange();
    });
    return h(
      "tr",
      { onclick: () => go(`r/${r.id}`) },
      h("td", { class: "domain" }, hostOf(r.baseUrl)),
      showProtocol ? h("td", {}, subjectLabel(r)) : null,
      h("td", {}, code(r.targetModel)),
      resultCell(r),
      h("td", { class: "muted" }, fmtTime(r.timestamp)),
      h("td", { class: "del" }, del),
    );
  });
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: "history-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "中转站"), showProtocol ? h("th", {}, "类型") : null, h("th", {}, "型号"), h("th", {}, "结果"), h("th", {}, "时间"), h("th", {}))),
      h("tbody", {}, rows),
    ),
  );
}

async function historyCard(p: Protocol, limit: number): Promise<HTMLElement> {
  const all = (await listHistory()).filter((r) => r.protocol === p);
  const card = h(
    "section",
    { class: "card" },
    h("div", { class: "history-head" }, h("h2", {}, "检测历史"), h("a", { href: "#history", class: "small" }, "全部记录 →")),
    h("p", { class: "muted small", style: "margin:0 0 8px" }, "只保存在这台电脑的浏览器里，不会上传。"),
    historyTable(all.slice(0, limit), false, () => void showForm(p)),
  );
  return card;
}

async function showHistoryPage(): Promise<void> {
  const all = await listHistory();
  const clear = h("button", { type: "button", class: "btn btn-sm btn-danger" }, "清空全部");
  clear.addEventListener("click", async () => {
    if (!confirm(`清空全部 ${all.length} 条检测记录？此操作无法撤销。`)) return;
    await clearHistory();
    void showHistoryPage();
  });
  view.replaceChildren(
    h("section", { class: "hero" }, h("h1", {}, "检测历史"), h("p", { class: "hero-sub" }, "所有检测记录只保存在这台电脑的浏览器里，不会上传。最多保留最近 200 条。")),
    h(
      "section",
      { class: "card" },
      h("div", { class: "history-head" }, h("h2", {}, `共 ${all.length} 条`), all.length ? clear : null),
      historyTable(all, true, () => void showHistoryPage()),
    ),
  );
}

// ---------------------------------------------------------------- boot

window.addEventListener("hashchange", route);
window.addEventListener("beforeunload", (e) => {
  if (run) e.preventDefault();
});
void loadSettings<Partial<FormState>>("form", {}).then((saved) => {
  form = { ...form, ...saved, models: { ...saved.models }, modes: { ...saved.modes }, official: { ...saved.official } };
  if (form.rememberKey && saved.apiKey) sessionKey = saved.apiKey;
  route();
});
