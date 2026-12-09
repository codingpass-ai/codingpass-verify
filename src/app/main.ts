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
import { getContent, type Feature, type PageContent, type UpdateNotice } from "./content";
import { lang, setLang, tr, type Lang } from "../i18n";
import { code, h, icon } from "./dom";
import { addReport, clearHistory, deleteReport, getReport, listHistory, loadSettings, saveSettings } from "./history";
import { DILUTION_KIND, badgeFor, displayName, fmtTime, helpFor, hostOf, modeLabel, protocolLabel, renderReport, subjectLabel, vendorLabel } from "./report";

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

function pageCopy(p: Protocol): PageCopy {
  switch (p) {
    case "anthropic":
      return {
        baseHint: [tr("中转站根 URL，插件会向其 ", "The relay's root URL; the extension sends test requests to its "), code("/v1/messages"), tr(" 发送测试请求。", " endpoint.")],
        basePlaceholder: "https://api.example.com",
        checksNote: "",
      };
    case "openai":
      return {
        baseHint: [tr("OpenAI 兼容根 URL，可填 ", "OpenAI-compatible root URL, e.g. "), code("https://api.example.com"), tr(" 或 ", " or "), code("https://api.example.com/v1"), tr("。", ".")],
        basePlaceholder: "https://api.example.com/v1",
        checksNote: "",
      };
    case "gemini":
      return {
        baseHint: [tr("Google 官方填 ", "For Google's official API use "), code("https://generativelanguage.googleapis.com/v1beta/openai"), tr("，中转站通常是 ", "; relays usually use "), code("/v1"), tr("。", ".")],
        basePlaceholder: "https://api.example.com/v1",
        checksNote: "",
      };
    default:
      return {
        baseHint: [],
        basePlaceholder: "https://api.example.com/v1",
        checksNote: tr(
          "不支持 temperature=0 的厂商一律不传 temperature；会思考的模型留足 token 预算。需要官方 Key 的「官方基线 Token 比对」不做。",
          "temperature is never sent (not every vendor accepts 0); thinking models get enough token budget. The \"official baseline token comparison\" needs an official key and is not done.",
        ),
      };
  }
}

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
let modelChangeListener: AbortController | null = null;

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
          ["quick", tr(`快速（约 15 秒，${n("quick")} 项）`, `Quick (~15 s, ${n("quick")} checks)`)],
          ["standard", tr(`标准（约 1–4 分钟，${n("standard")} 项）`, `Standard (~1–4 min, ${n("standard")} checks)`)],
        ]
      : [
          ["quick", tr(`快速（约 15–30 秒，${n("quick")} 项）`, `Quick (~15–30 s, ${n("quick")} checks)`)],
          ["standard", tr(`标准（约 30–75 秒，${n("standard")} 项）`, `Standard (~30–75 s, ${n("standard")} checks)`)],
          ["full", tr(`完整（约 45–120 秒，全 ${n("full")} 项常规检测）`, `Full (~45–120 s, all ${n("full")} regular checks)`)],
        ];
  return opts.map(([v, t]) => h("option", { value: v }, t));
}

async function showForm(p: Protocol): Promise<void> {
  const def = PROTOCOLS[p];
  const copy = pageCopy(p);

  const baseUrl = h("input", { type: "url", id: "base_url", required: true, placeholder: copy.basePlaceholder, value: form.baseUrl, spellcheck: "false" });
  const apiKey = h("input", { type: "password", id: "api_key", required: true, placeholder: "sk-...", value: sessionKey, spellcheck: "false" });
  const remember = h("input", { type: "checkbox", checked: form.rememberKey });
  const mode = h("select", { id: "mode" }, depthOptions(p));
  mode.value = form.modes[p] ?? "standard";
  if (!mode.value) mode.value = "standard";
  const errorBox = h("div", { class: "form-error", hidden: true });
  const submit = h("button", { type: "submit", class: "btn btn-primary" }, tr("开始检测", "Start check"));

  // --- model fields (domestic: vendor + official model + optional relay name)
  let modelBlock: HTMLElement;
  let readModel: () => { model: string; vendor?: string; officialModel?: string };
  let baseHintEl: HTMLElement;
  const modelHint = h("p", { class: "hint" }, getContent(p).modelHint ?? "");

  if (p === "domestic") {
    const vendor = h("select", { id: "vendor" }, VENDORS.map((v) => h("option", { value: v.id }, vendorLabel(v.label))));
    vendor.value = vendorById(form.vendor)?.id ?? "deepseek";
    const official = h("select", { id: "official" });
    const relayModel = h("input", { type: "text", id: "relay_model", placeholder: tr("留空就用上面型号的官方名", "Leave empty to use the official name above"), value: form.relayModel, spellcheck: "false" });
    baseHintEl = h("p", { class: "hint" });
    const fillOfficial = () => {
      const v = vendorById(vendor.value)!;
      official.replaceChildren(...v.models.map((m) => h("option", { value: m }, m)));
      official.value = form.official[v.id] && v.models.includes(form.official[v.id]) ? form.official[v.id] : v.models[0];
      baseHintEl.replaceChildren(
        tr("填到 ", "The part before "),
        code("/chat/completions"),
        tr(" 的上一级，中转站通常是 ", "; relays usually end in "),
        code("/v1"),
        tr("。官方地址是 ", ". Official: "),
        code(v.officialBaseUrl),
        tr("。", "."),
      );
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
        h("div", { class: "field" }, h("label", { for: "vendor" }, tr("厂商", "Vendor")), vendor),
        h("div", { class: "field" }, h("label", { for: "official" }, tr("型号", "Model")), official),
      ),
      h(
        "div",
        { class: "field", id: "relay-model-field" },
        h("label", { for: "relay_model" }, tr("该站的模型名（选填）", "Relay's name for this model (optional)")),
        relayModel,
        h(
          "p",
          { class: "hint" },
          tr("中转站给这个型号起了别的名字时填在这里，例如 ", "If the relay uses its own name for this model, enter it here, e.g. "),
          code("deepseek-v4.1-flash"),
          tr(" 或站长自己的路由名。请求按这个名字发，评判仍按上面选的官方型号。", " or a custom route name. Requests use this name; results are judged against the official model above."),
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
      if (other && other !== p) setHint(modelHint, tr(`这看起来是 ${protocolLabel(other)} 的模型，要检测它请切到「${protocolLabel(other)}」页。`, `This looks like a ${protocolLabel(other)} model; switch to the ${protocolLabel(other)} page to check it.`), "err");
      else if (modelHint.classList.contains("err")) setHint(modelHint, "");
    };
    const box = combo({
      id: "model",
      value: form.models[p] ?? def.modelChoices[0],
      placeholder: def.modelChoices[0],
      groups: [{ label: tr("推荐模型", "Suggested models"), items: def.modelChoices }],
      onChange: onModelChange,
    });
    const model = box.input;
    const fetchBtn = h("button", { type: "button", class: "link-btn" }, tr("从中转站获取模型列表", "Fetch model list"));
    fetchBtn.addEventListener("click", async () => {
      const base = baseUrl.value.trim();
      const key = apiKey.value.trim();
      if (!validUrl(base) || !key) return setHint(modelHint, tr("先填写中转站接口地址和 API 密钥", "Enter the base URL and API key first"), "err");
      const granted = requestHostPermission(base);
      fetchBtn.disabled = true;
      setHint(modelHint, tr("正在获取模型列表…", "Fetching model list…"));
      try {
        if (!(await granted)) return setHint(modelHint, tr("没有授予访问该站点的权限", "Access to this site was not granted"), "err");
        const r = await listModels(base, key);
        if (!r.ok || !r.supported) return setHint(modelHint, r.error ?? tr("该站不提供模型列表", "This relay doesn't provide a model list"), r.ok ? "" : "err");
        const mine = r.byProtocol[p];
        box.setGroups([
          ...(mine.length ? [{ label: tr(`该站可用（${mine.length}）`, `Available on this relay (${mine.length})`), items: mine }] : []),
          { label: tr("推荐模型", "Suggested models"), items: def.modelChoices },
        ]);
        let text = tr(`该站共 ${r.all.length} 个模型，其中 ${protocolLabel(p)} ${mine.length} 个，已列在下拉框最上面。`, `The relay has ${r.all.length} models, ${mine.length} of them ${protocolLabel(p)}; they are listed at the top of the dropdown.`);
        const others = (["anthropic", "openai", "gemini", "domestic"] as Protocol[]).filter((x) => x !== p && r.byProtocol[x].length);
        if (!mine.length && others.length) text += tr(` 这把 Key 能用的是 ${others.map((x) => `${protocolLabel(x)} ${r.byProtocol[x].length} 个`).join("、")}。`, ` This key can use: ${others.map((x) => `${protocolLabel(x)} ${r.byProtocol[x].length}`).join(", ")}.`);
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
        h("div", { class: "label-row" }, h("label", { for: "model" }, tr("目标模型", "Model")), fetchBtn),
        box.el,
        modelHint,
      ),
      h("div", { class: "field" }, h("label", { for: "mode" }, tr("检测深度", "Depth")), mode),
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
    const tiers = lc.standardTiers.map(k).join(" → ");
    lcStdHint.replaceChildren(
      tr(
        `额外发 ${tiers} tokens 探针，验证中转站是否真实兑现宣传的 context window（识别截断 / 路由到小窗口模型），任一档失败立即停。安全拒绝或上游限流会显示「无法判断」，不会被算成中转站造假。`,
        `Sends extra ${tiers}-token probes to verify the relay really delivers the advertised context window (catches truncation / routing to a smaller-window model), stopping at the first failure. Safety refusals or upstream rate limits show as "can't tell" and are not counted as fraud.`,
      ),
      lc.skippedStandard.length && lc.knownCtx
        ? tr(`当前模型上限 ${k(lc.ctx)}，${lc.skippedStandard.map(k).join("、")} 档会跳过。`, ` This model's limit is ${k(lc.ctx)}, so the ${lc.skippedStandard.map(k).join(", ")} tier is skipped.`)
        : "",
      strong(
        tr(
          ` 当前模型${lc.standardTiers.length === 3 ? "三" : "两"}档输入成本估算约 ${usd(lc.standardCost)}；实际费用由你的 API Key 支付。`,
          ` Estimated input cost for these ${lc.standardTiers.length} tiers with this model: about ${usd(lc.standardCost)}, paid with your API key.`,
        ),
      ),
      lc.knownCtx ? "" : tr("（没有收录该模型的上下文上限，按 128k 保守估计，所以 200k 档会跳过；想测更大窗口请用极限检测。）", " (This model's context limit isn't known, so 128k is assumed and the 200k tier is skipped; use the extreme check for larger windows.)"),
      lc.knownRate ? "" : tr("（没有收录该模型的单价，按 $1 / 百万 token 估算。）", " (This model's price isn't known; estimated at $1 per million tokens.)"),
    );
    const ext = lc.extremeTiers.map(k).join(" → ");
    lcExtHint.replaceChildren(
      tr(
        `按模型上限等比探测（当前模型上限 ${k(lc.ctx)}${lc.knownCtx ? "" : "，未收录，按保守值"}，会真实测试 ${ext}），能抓「宣传 1M 实际只给 200k」这类高端中转站欺诈，标准档测不到。耗时可达 15 分钟。`,
        `Probes in proportion to the model's limit (this model: ${k(lc.ctx)}${lc.knownCtx ? "" : ", not known, conservative value"}; actually tests ${ext}). Catches "advertised 1M, actually 200k" fraud that the standard check misses. Can take up to 15 minutes.`,
      ),
      strong(tr(` 当前模型极限档输入成本估算约 ${usd(lc.extremeCost)}，由你的 API Key 支付。`, ` Estimated input cost with this model: about ${usd(lc.extremeCost)}, paid with your API key.`)),
    );
  };
  if (def.supportsLongContext) {
    updateLcHints(readModel().model);
    // One listener per rendered form: drop the previous page's.
    modelChangeListener?.abort();
    modelChangeListener = new AbortController();
    view.addEventListener("model-change", ((e: CustomEvent<string>) => updateLcHints(e.detail)) as EventListener, { signal: modelChangeListener.signal });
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
            strong(tr("深度检测：长上下文真实性", "Deep check: long-context authenticity")),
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
            strong(tr("极限检测：模型完整 context", "Extreme check: the model's full context")),
            lcExtHint,
          ),
        ),
      ]
    : [];

  const formEl = h(
    "form",
    { autocomplete: "off" },
    p === "domestic" ? modelBlock : null,
    h("div", { class: "field" }, h("label", { for: "base_url" }, tr("中转站接口地址", "Relay base URL")), baseUrl, baseHintEl),
    h(
      "div",
      { class: "field" },
      h("label", { for: "api_key" }, tr("API 密钥", "API key")),
      apiKey,
      h("label", { class: "inline-check" }, remember, tr("记住 Key（只保存在这台电脑的浏览器里）", "Remember key (stored only in this computer's browser)")),
    ),
    p === "domestic" ? h("div", { class: "field" }, h("label", { for: "mode" }, tr("检测深度", "Depth")), mode) : modelBlock,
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
    if (run) return showError(errorBox, tr("已有一个检测在进行中", "A check is already running"), [tr("等它结束，或到「检测进行中」页停止它。", "Wait for it to finish, or stop it on the running page.")]);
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
    if (!validUrl(input.baseUrl)) return showError(errorBox, tr("中转站接口地址不对", "Invalid base URL"), [tr("需要以 http:// 或 https:// 开头。", "It must start with http:// or https://.")]);
    if (input.apiKey.length < 8) return showError(errorBox, tr("API 密钥看起来不完整", "The API key looks incomplete"), []);
    if (!input.model) return showError(errorBox, tr("请填写目标模型", "Enter a model"), []);
    // Must be called synchronously inside the submit handler (user gesture).
    const granted = requestHostPermission(input.baseUrl);
    void startRun(input, granted, false, errorBox, submit);
  });

  const content = getContent(p);
  const formCard = h("section", { class: "card form-card", id: "detect-form" }, formEl);
  const checks = def.display.filter(([n]) => n !== "long_context" || def.supportsLongContext);
  const history = await historyCard(p, 10);
  // Re-check: the user may have navigated away while history was loading.
  if (PROTOCOL_OF[location.hash.replace(/^#/, "") || "claude"] !== p) return;
  const sections: Array<HTMLElement | null> = [
    h("section", { class: "hero" }, h("h1", {}, content.title), h("p", { class: "hero-sub answer-capsule" }, content.capsule)),
    privacyBanner(),
    content.notice ? updateNotice(p, content.notice) : null,
    content.tier ? h("section", { class: "card note-card" }, h("strong", {}, `${content.tier.title}${tr("：", ": ")}`), content.tier.body) : null,
    formCard,
    content.features ? featuresRow(content.features) : null,
    content.faq ? faqSection(content.faq) : null,
    p === "domestic"
      ? h(
          "section",
          { class: "card" },
          h("h2", {}, tr("检测哪些项", "What is checked")),
          h(
            "ul",
            { class: "checks-grid" },
            checks.map(([n, label]) => h("li", {}, displayName(n, label), h("span", { class: "muted small" }, ` — ${helpFor(p, n)}`))),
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
    { class: "product-update-notice", "aria-label": tr("新模型支持", "New model support") },
    h(
      "div",
      { class: "product-update-copy" },
      h("div", { class: "product-update-kicker" }, h("span", { class: "product-update-dot" }), h("span", {}, tr("新模型支持", "New model support"))),
      h("h2", {}, n.title),
      h("p", {}, n.body),
    ),
    h(
      "div",
      { class: "product-update-side" },
      h("div", { class: "product-update-actions" }, go, h("a", { class: "product-update-link", href: "#history" }, tr("查看检测历史 →", "View history →"))),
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
  const header = h("div", { class: "faq-header" }, h("h2", {}, tr("常见问题（精选）", "FAQ")));
  if (faq.toggle) {
    const btn = (mode: string, label: string) => {
      const el = h("button", { type: "button", class: `faq-mode-btn${mode === "layperson" ? " faq-mode-active" : ""}`, "data-faq-mode": mode }, label);
      el.addEventListener("click", () => {
        sec.setAttribute("data-mode", mode);
        for (const x of header.querySelectorAll(".faq-mode-btn")) x.classList.toggle("faq-mode-active", x === el);
      });
      return el;
    };
    header.append(h("div", { class: "faq-mode-toggle", role: "tablist", "aria-label": tr("选择回答风格", "Answer style") }, btn("layperson", tr("通俗解释", "Plain")), btn("developer", tr("开发者技术", "Technical"))));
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
const usd = (v: number) => (v < 0.01 ? tr("不到 $0.01", "under $0.01") : `$${v.toFixed(2)}`);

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
      h("strong", {}, tr("API Key 只用于本次检测，请求直接从你的浏览器发到中转站，不经过任何第三方服务器。", "Your API key is used only for this check. Requests go straight from your browser to the relay, never through a third-party server.")),
      h("p", {}, tr("检测记录只保存在这台电脑的浏览器里；Key 不会保存，除非你勾选「记住 Key」。", "Results are stored only in this computer's browser. The key is not saved unless you tick \"Remember key\".")),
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
  if (!(await granted)) return showError(errorBox, tr("需要授予访问该中转站的权限", "Access to this relay is required"), [tr("插件只申请你填写的这一个站点。", "The extension only asks for the one site you entered.")]);
  form.baseUrl = input.baseUrl;
  sessionKey = input.apiKey;
  void persist();

  const ctrl = new AbortController();
  run = { input, ctrl, started: performance.now(), plan: [], done: new Map(), startedNames: new Set(), requests: 0, phase: "preflight" };
  if (!force) {
    submit.disabled = true;
    submit.textContent = tr("预检中：确认模型可用…", "Preflight: checking the model is available…");
    let err: string | null;
    try {
      err = await preflight(input.protocol, input.baseUrl, input.apiKey, input.model, ctrl.signal, input.vendor);
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    submit.disabled = false;
    submit.textContent = tr("开始检测", "Start check");
    if (err) {
      run = null;
      const again = h("button", { type: "button", class: "btn btn-sm" }, tr("仍然检测", "Check anyway"));
      again.addEventListener("click", () => void startRun(input, Promise.resolve(true), true, errorBox, submit));
      return showError(errorBox, tr(`模型 ${input.model} 在该中转站上请求失败`, `Request for ${input.model} failed on this relay`), [err], [again]);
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
      if (box) showError(box, tr("检测出错", "Check failed"), [e instanceof Error ? e.message : String(e)]);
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
    view.replaceChildren(h("section", { class: "card running-card" }, h("div", { class: "running-top" }, h("h2", {}, tr("当前没有进行中的检测", "No check is running")), h("p", {}, h("a", { href: "#history" }, tr("查看检测历史 →", "View history →"))))));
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
  const secs = ((performance.now() - run.started) / 1000).toFixed(0);
  return tr(`已发 ${run.requests} 个请求 · 已用 ${secs} 秒`, `${run.requests} requests sent · ${secs} s elapsed`);
}

function renderRunning(): void {
  if (!run) return;
  const r = run;
  const stop = h("button", { type: "button", class: "btn btn-danger" }, tr("停止检测", "Stop"));
  stop.addEventListener("click", () => {
    stop.disabled = true;
    stop.textContent = tr("正在停止…", "Stopping…");
    r.ctrl.abort();
  });
  const rows = r.plan.map((d) => {
    const done = r.done.get(d.name);
    const b = done ? badgeFor(done) : null;
    const state = done ? icon(b!.kind) : r.startedNames.has(d.name) ? icon("spin") : icon("muted");
    const status = done ? b!.text : d.kind === "passive" ? tr("随其他请求观察", "Observes other requests") : r.startedNames.has(d.name) ? tr("检测中", "Running") : tr("等待", "Waiting");
    return h(
      "li",
      { class: `check-${b ? b.kind : "muted"}` },
      h(
        "div",
        { class: "check-row" },
        h("span", { class: "check-icon" }, state),
        h("span", {}, h("span", { class: "check-label" }, displayName(d.name, d.displayName)), h("span", { class: "check-desc" }, helpFor(r.input.protocol, d.name))),
        h("span", { class: "check-status" }, status),
      ),
    );
  });
  const v = r.input.protocol === "domestic" ? vendorById(r.input.vendor) : null;
  const label = v ? vendorLabel(v.label) : protocolLabel(r.input.protocol);
  view.replaceChildren(
    h(
      "section",
      { class: "card running-card" },
      h(
        "div",
        { class: "running-top" },
        h("div", { class: "spinner" }),
        h("h2", {}, r.phase === "preflight" ? tr("预检中…", "Preflight…") : tr("正在检测中…", "Checking…")),
        h("p", { class: "muted", style: "margin:0" }, `${label}${tr(" · 模型 ", " · model ")}`, code(r.input.model), tr(" · 深度 ", " · depth "), code(modeLabel(r.input.mode)), tr(" · 中转站 ", " · relay "), code(r.input.baseUrl)),
        h("p", { class: "muted small running-meta" }, runningMeta()),
      ),
      h("ul", { class: "check-list" }, rows),
      h("div", { class: "running-actions" }, stop),
      h("p", { class: "muted small", style: "text-align:center;margin:12px 0 0" }, tr("可以切到别的页面，检测会继续在这个标签页里跑；关闭标签页会中断检测。", "You can switch to other pages; the check keeps running in this tab. Closing the tab stops it.")),
    ),
  );
}

// ---------------------------------------------------------------- report

async function showReport(id: string): Promise<void> {
  const report = await getReport(id);
  if (!report) {
    view.replaceChildren(h("section", { class: "card" }, h("h2", {}, tr("找不到这条记录", "Record not found")), h("p", {}, tr("可能已经被删除。", "It may have been deleted. "), h("a", { href: "#history" }, tr("查看检测历史 →", "View history →")))));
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
        if (!confirm(tr("删除这条检测记录？", "Delete this record?"))) return;
        await deleteReport(report.id);
        go("history");
      },
    }),
  );
}

// ---------------------------------------------------------------- history

function resultCell(r: DetectionReport): HTMLElement {
  if (r.runError) return h("td", { class: "res-fail" }, r.cancelled ? tr("已取消", "Cancelled") : tr("检测无效", "Invalid run"));
  const d = assessDilution(r);
  const cls = { ok: "res-ok", warn: "res-warn", fail: "res-fail", muted: "res-muted" }[DILUTION_KIND[d.level]];
  return h("td", { class: cls }, `${Math.round(r.totalScore)}${tr(" 分", "")} · ${d.headline}`);
}

function historyTable(items: DetectionReport[], showProtocol: boolean, onChange: () => void): HTMLElement {
  if (!items.length) return h("p", { class: "empty" }, tr("还没有检测记录。", "No checks yet."));
  const rows = items.map((r) => {
    const del = h("button", { type: "button", class: "del-btn", title: tr("删除这条记录", "Delete this record") }, tr("删除", "Delete"));
    del.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm(tr("删除这条检测记录？", "Delete this record?"))) return;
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
      h("thead", {}, h("tr", {}, h("th", {}, tr("中转站", "Relay")), showProtocol ? h("th", {}, tr("类型", "Type")) : null, h("th", {}, tr("型号", "Model")), h("th", {}, tr("结果", "Result")), h("th", {}, tr("时间", "Time")), h("th", {}))),
      h("tbody", {}, rows),
    ),
  );
}

async function historyCard(p: Protocol, limit: number): Promise<HTMLElement> {
  const all = (await listHistory()).filter((r) => r.protocol === p);
  const card = h(
    "section",
    { class: "card" },
    h("div", { class: "history-head" }, h("h2", {}, tr("检测历史", "History")), h("a", { href: "#history", class: "small" }, tr("全部记录 →", "All records →"))),
    h("p", { class: "muted small", style: "margin:0 0 8px" }, tr("只保存在这台电脑的浏览器里，不会上传。", "Stored only in this computer's browser; never uploaded.")),
    historyTable(all.slice(0, limit), false, () => void showForm(p)),
  );
  return card;
}

async function showHistoryPage(): Promise<void> {
  const all = await listHistory();
  const clear = h("button", { type: "button", class: "btn btn-sm btn-danger" }, tr("清空全部", "Clear all"));
  clear.addEventListener("click", async () => {
    if (!confirm(tr(`清空全部 ${all.length} 条检测记录？此操作无法撤销。`, `Delete all ${all.length} records? This can't be undone.`))) return;
    await clearHistory();
    void showHistoryPage();
  });
  view.replaceChildren(
    h("section", { class: "hero" }, h("h1", {}, tr("检测历史", "History")), h("p", { class: "hero-sub" }, tr("所有检测记录只保存在这台电脑的浏览器里，不会上传。最多保留最近 200 条。", "All records are stored only in this computer's browser and never uploaded. The latest 200 are kept."))),
    h(
      "section",
      { class: "card" },
      h("div", { class: "history-head" }, h("h2", {}, tr(`共 ${all.length} 条`, `${all.length} records`)), all.length ? clear : null),
      historyTable(all, true, () => void showHistoryPage()),
    ),
  );
}

// ---------------------------------------------------------------- boot

window.addEventListener("hashchange", route);
window.addEventListener("beforeunload", (e) => {
  if (run) e.preventDefault();
});
/** Header nav, footer and the 中文 / EN switch (static HTML, re-labelled per language). */
function applyChrome(): void {
  const labels: Record<string, string> = {
    anthropic: "Claude",
    openai: "OpenAI",
    gemini: "Gemini",
    domestic: tr("国产模型", "Chinese models"),
    history: tr("检测历史", "History"),
  };
  for (const a of document.querySelectorAll<HTMLAnchorElement>("#nav a")) a.textContent = labels[a.dataset.route!] ?? a.textContent;
  navRunning.lastChild!.textContent = tr("检测进行中", "Check running");
  document.title = tr("CodingPass · 中转站检测", "CodingPass · Relay check");
  const footer = document.getElementById("footer-text")!;
  const link = (href: string, text: string) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
  footer.replaceChildren(
    ...(lang() === "en"
      ? [
          "Detection logic adapted from the open-source project ",
          link("https://github.com/canarybyte/veridrop", "Veridrop"),
          " (canarybyte/veridrop, AGPL-3.0); page layout follows ",
          link("https://veridrop.app", "veridrop.app"),
          ". This extension is also open source under AGPL-3.0.",
        ]
      : [
          "检测逻辑基于开源项目 ",
          link("https://github.com/canarybyte/veridrop", "Veridrop"),
          "（canarybyte/veridrop，AGPL-3.0）改写，页面布局参照 ",
          link("https://veridrop.app", "veridrop.app"),
          "。本插件同样以 AGPL-3.0 开源。",
        ]),
  );
  for (const b of document.querySelectorAll<HTMLButtonElement>("#lang-toggle button")) {
    b.classList.toggle("active", b.dataset.lang === lang());
    b.setAttribute("aria-pressed", String(b.dataset.lang === lang()));
  }
}

for (const b of document.querySelectorAll<HTMLButtonElement>("#lang-toggle button")) {
  b.addEventListener("click", () => {
    const l = b.dataset.lang as Lang;
    if (l === lang()) return;
    setLang(l);
    void saveSettings("lang", l);
    applyChrome();
    // The running view re-renders itself; everything else re-renders from the route.
    if (location.hash === "#running") renderRunning();
    else route();
  });
}

void Promise.all([loadSettings<Partial<FormState>>("form", {}), loadSettings<Lang | null>("lang", null)]).then(([saved, savedLang]) => {
  form = { ...form, ...saved, models: { ...saved.models }, modes: { ...saved.modes }, official: { ...saved.official } };
  if (form.rememberKey && saved.apiKey) sessionKey = saved.apiKey;
  // First run: follow the browser language.
  setLang(savedLang ?? (navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en"));
  applyChrome();
  route();
});
