// Page copy for the four detection pages: hero, "新模型支持" notice, tier box,
// features row and FAQ. Copy and structure adapted from Veridrop's
// web/templates and web/faq_data.py (AGPL-3.0), reworded for an extension that
// runs entirely in the user's browser. The update notices and the 国产模型 page
// are this project's own.

import type { Protocol } from "../core/types";
import { pick } from "../i18n";
import { code, h } from "./dom";

type Nodes = Array<Node | string>;
const b = (s: string) => h("strong", {}, s);

export interface UpdateNotice {
  title: string;
  body: string;
  cta: string;
  model: string;
}

export interface Feature {
  title: string;
  body: Nodes;
}

export interface FaqItem {
  q: Nodes;
  a: Nodes[];
}

export interface PageContent {
  title: string;
  capsule: Nodes;
  /** Under the model field. */
  modelHint?: string;
  notice?: UpdateNotice;
  tier?: { title: string; body: Nodes };
  features?: Feature[];
  faq?: {
    /** Show the "通俗解释 / Plain" tag next to the FAQ heading. */
    plainTag?: boolean;
    items: FaqItem[];
    more?: Nodes;
  };
}

const CONTENT_ZH: Record<Protocol, PageContent> = {
  anthropic: {
    title: "这家 Claude API 中转站，是真原生吗？",
    capsule: [
      b("CodingPass"),
      " 用 Claude ",
      b("thinking signature 签名级验证"),
      "（Anthropic 服务端签名，中转站造不出来）+ 10 项辅助检测，",
      b("1 分钟"),
      "识别中转站是真原生透传，还是用 Kiro / Amazon Q / Bedrock 等替身伪装。免费，全程在你自己的浏览器里运行。",
    ],
    modelHint: "点击可见预设模型；若中转站使用自定义 Claude 模型名，也可直接输入。",
    notice: {
      title: "新增 Claude Fable 5.2",
      body: "现在可以检测 Fable 5.2 了，Fable 5.1、Fable 5、Opus 5.5、Opus 5、Sonnet 5.5、Haiku 5.5 也都能测。每次检测会查 thinking 签名、工具调用和 Token 用量，还可以加跑标准或 1M 极限长上下文探针，看中转站给你的到底是不是最新的 Claude。",
      cta: "测一下 Fable 5.2",
      model: "claude-fable-5-2",
    },
    features: [
      {
        title: "签名级真伪验证 ⭐",
        body: ["利用 Claude thinking 块返回的服务端 ", code("signature"), " 字段——换成别家模型的中转站", b("给不出来"), "，是最硬的鉴别指标。"],
      },
      {
        title: "字段级规范对比",
        body: ["逐字段核对 ", code("input_tokens"), "、", code("tool_use"), " ID、SSE 事件序列、stream / non-stream 一致性，按官方 Anthropic 接口规范 1:1 对照。"],
      },
      {
        title: "检测记录存本机",
        body: ["每次检测都存进本机浏览器的检测历史，随时回看、复制 JSON 存档，", b("不上传任何服务器"), "。"],
      },
    ],
    faq: {
      plainTag: true,
      items: [
        {
          q: ["thinking signature 是什么？为什么是真伪验证的金标准？"],
          a: [
            [
              "Claude 在思考问题的时候，",
              b("Anthropic 服务器会盖一个密码“指纹”"),
              "（就像快递包裹外面贴的 Anthropic 官方封条）。这个封条只有 Anthropic 自己能盖出来，中转站想伪造也伪造不了。插件检测的就是这个封条——中转站给你的回复里没有封条 / 封条不对，那它就",
              b("不是真 Claude"),
              "，可能给你换成了别的便宜模型在跑。",
            ],
          ],
        },
        {
          q: ["Claude 中转站怎么挑？哪些信号说明它靠谱？"],
          a: [
            [
              "三步傻瓜判断：① 用插件测一次，",
              b("总分 85 分以上"),
              "基本能用，100 分通常是 1:1 透传官方；② 看报告里有没有",
              b("红色“严重”标记"),
              "，有就说明它可能在偷换模型，直接换一家；③ 隔几天再测几次，",
              b("检测历史里多次都稳定高分"),
              "的更可信。便宜的中转站多半有水分，看分数比看价格重要。",
            ],
          ],
        },
        {
          q: ["Kiro / Amazon Q 假冒 Claude 怎么识破？"],
          a: [
            [
              "有些中转站后端其实用的是 Amazon 自家“包装过的 Claude”（产品名叫 Kiro 或 Amazon Q）。Amazon 这版会把 Claude 的",
              b("思考“指纹”删掉"),
              "——因为他们走的是简化接口。插件一测，看不到 Anthropic 的指纹封条 = 立刻判定",
              b("不是真 Claude"),
              "。简单说，就是用一个中转站",
              b("无法伪造的东西"),
              "当照妖镜，假冒货很快露馅。",
            ],
          ],
        },
        {
          q: ["插件会记录我的 API key 吗？"],
          a: [
            [
              b("不会上传"),
              "。请求直接从你的浏览器发到中转站，不经过任何第三方服务器。Key 只在这一次检测里用；只有你勾选「记住 Key」，才会保存在这台电脑的浏览器里。检测记录里看到的也是打码版（像 sk-y7xU••••••0h）。代码开源，担心的话可以自己审计。",
            ],
          ],
        },
      ],
    },
  },

  openai: {
    title: "OpenAI / GPT 中转站检测",
    capsule: [
      b("CodingPass"),
      " 通过 8 项 Chat Completions 协议检测 + ",
      b("usage 字段后端指纹识别"),
      "，",
      b("1 分钟"),
      "识别中转站是真透传 GPT，还是把请求偷偷转给 Claude / Gemini 后端再伪装成 OpenAI 响应。免费，全程在你自己的浏览器里运行。",
    ],
    notice: {
      title: "新增 GPT‑6.2 Astra / Sol",
      body: "GPT‑6.2 Astra 和 GPT‑6.2 Sol 现在都能测，检查接口返回、工具调用、结构化输出、流式与非流式是否一致和 Token 用量，长上下文检测可按需开启（标准或极限）。如果中转站要求 GPT‑6 系列的函数调用走 Responses API，插件会自动切过去测。GPT‑6 Astra 等老型号照常支持。",
      cta: "测一下 GPT‑6.2",
      model: "gpt-6.2-astra",
    },
    tier: {
      title: "行为/协议级验证",
      body: ["本检测无法可靠区分高配模型真品与低配模型伪装。检测的是中转站接口是否符合 OpenAI Chat Completions 协议规范、能力是否完整、usage 字段是否符合官方响应形状。"],
    },
    features: [
      { title: "Chat Completions", body: ["验证 ", code("chatcmpl-"), "、", code("chat.completion"), "、choices、finish_reason、usage 等官方响应结构。"] },
      { title: "能力完整性", body: ["执行 tool call 与 JSON schema 探测，识别把 OpenAI 协议包装成简化文本接口的中转层。"] },
      { title: "字段差异", body: ["记录 stream / non-stream 一致性与 usage 字段结构，识别常见包装层和协议适配异常。"] },
    ],
    faq: {
      items: [
        {
          q: ["我花钱买的是 GPT，怎么知道中转站没偷偷换成更便宜的模型？"],
          a: [
            ["看响应里有没有「穿帮」的字段。OpenAI 官方回包里只会出现三个 token 计数字段；但如果中转站偷偷把你的请求转给了 Claude 后端、再包装成 OpenAI 格式发回来，Anthropic 那边的字段经常会跟着漏出来。插件一旦在响应里抓到这种本不该出现的字段，就会把它标记成「严重问题」，结论直接定为「明显掺水」。"],
            [h("span", { class: "muted small" }, "简单说：正版 GPT 会按 OpenAI 自家说明书回话，冒牌的偷懒包装层经常露出对面厂家的痕迹。")],
          ],
        },
        {
          q: ["我得了 75 分，为什么结论还是「疑似掺水」？"],
          a: [
            ["分数只是其中一个维度。插件还会看「有没有严重问题」——哪怕分数到了通过线，只要存在 1 条严重问题（比如上面说的字段穿帮），结论就不会是「未发现掺水」。"],
            ["遇到这种情况通常意味着：接口能用、能返回结果，但跑的可能不是你以为的那个模型。如果你只是聊天、写写日常文本可能没大问题；但如果用来跑代码、做严肃任务，建议换一家。"],
          ],
        },
        {
          q: ["这把 key 测不出 GPT 模型，是中转站挂了吗？"],
          a: [
            ["大概率不是中转站坏了，而是", b("这把 key 没开通 GPT 模型权限"), "。很多综合中转站把模型按厂家分组卖，有的客户买的是 Claude 卡、有的是 Gemini 卡，没买就调不出对应模型。"],
            ["点「目标模型」旁边的「从中转站获取模型列表」，插件会看一眼这把 key 能用哪些模型——如果 GPT 一个都没有，会提示你它实际能用几个 Claude / Gemini / 国产模型，切到对应页面去测就行。"],
          ],
        },
        {
          q: ["为什么 OpenAI 的检测不像 Claude 那样能「拍胸脯保证真伪」？"],
          a: [
            ["因为 OpenAI 没在响应里放「签名」级别的防伪码。Claude 有一种叫 ", b("thinking signature"), " 的服务端签名，中转站换了模型就给不出来，所以 Claude 那边能给出非常确定的结论。"],
            ["OpenAI 这边只能从「行为像不像 GPT、字段格式对不对、能力完不完整」这些间接线索判断，所以口径是「", b("行为/协议级"), "」检测——能告诉你「看起来正常」或者「看起来可疑」，但做不到 100% 证明。想要确定结论，推荐用 Claude 模型检测同一家中转站。"],
          ],
        },
      ],
    },
  },

  gemini: {
    title: "Gemini API 中转站检测",
    capsule: [
      b("CodingPass"),
      " 通过 OpenAI 兼容协议（",
      code("POST /chat/completions"),
      "）探测 Gemini 中转站，",
      b("7 项检测"),
      "覆盖协议规范、function calling、structured output、流式一致性和 usage 字段。适配 Gemini 3 / 4 ",
      b("thinking-by-default"),
      " 模型的特殊处理。免费，全程在你自己的浏览器里运行。",
    ],
    notice: {
      title: "新增 Gemini 4 Neon / Hydrogen",
      body: "Gemini 4 Neon 和 Hydrogen 现在都能测，检查接口返回、函数调用、结构化输出、流式一致性和 Token 用量。思考模型回答前会先用掉一部分 Token，探针为此留了余量，不会因为回答被截断而误判。",
      cta: "测一下 Neon",
      model: "gemini-4-neon",
    },
    tier: {
      title: "协议级验证",
      body: [
        "本检测验证 Gemini 中转站的 OpenAI 兼容协议实现是否完整，不提供加密级模型真伪证明。Google 官方 OpenAI 兼容端点是 ",
        code("https://generativelanguage.googleapis.com/v1beta/openai"),
        "；第三方中转站通常在 ",
        code("/v1"),
        " 暴露同样的协议。",
      ],
    },
    features: [
      { title: "OpenAI 兼容协议", body: ["统一通过 ", code("POST /chat/completions"), " 探测，覆盖 Google 官方 ", code("/v1beta/openai"), " 和绝大多数第三方中转站的 ", code("/v1"), " 端点。"] },
      { title: "关键能力", body: ["探测 tool 调用、JSON schema strict 模式、流式与非流式响应一致性，识别能力缺失或参数没有透传的中转层。"] },
      { title: "用量字段", body: ["检查 ", code("usage.prompt_tokens / completion_tokens / total_tokens"), " 自洽性，以及流式 ", code("include_usage"), " 是否被中转站如实透传。"] },
    ],
    faq: {
      items: [
        {
          q: ["为什么 Gemini API 中转站经常 model_not_found？"],
          a: [
            [
              "三种可能：① 中转站只代理部分 Gemini 模型（很多中转站只有 3.x / 4 preview 系列，没有 2.5）；② 模型名拼写差异（",
              code("gemini-2.5-flash"),
              " vs ",
              code("models/gemini-2.5-flash"),
              "）；③ 模型已下架。插件开始检测前会先发一个极小的预检请求，模型不可用会直接提示；也可以点「从中转站获取模型列表」看它实际有哪些。",
            ],
          ],
        },
        {
          q: ["Gemini 3 / 4 检测时 max_completion_tokens 应该填多少？"],
          a: [["不用自己填，插件已经处理好。Gemini 3 / 4 默认开 thinking，会先消耗几十个 reasoning_tokens 才输出文本；如果上限太小（< 32），thinking 占满后没空间出文本，响应就是空字符串 + finish_reason=length。插件每项探针都预留了足够额度。"]],
        },
        {
          q: ["为什么不支持 Gemini 原生 ", code("/v1beta/models/X:generateContent"), " 路径？"],
          a: [["绝大多数第三方 Gemini 中转站只暴露 OpenAI 兼容协议，Google 官方也提供 OpenAI 兼容端点 ", code("/v1beta/openai"), "。维护两套独立的检测逻辑成本高，且容易因为翻译层导致结果失真，所以集中在 OpenAI 兼容路径上做透。"]],
        },
        {
          q: ["Google 官方 Gemini API 也能用插件测吗？"],
          a: [["可以。接口地址填 ", code("https://generativelanguage.googleapis.com/v1beta/openai"), "，API 密钥用 Google AI Studio 申请的 ", code("AIza..."), " key。Google 官方端点应该 7 项全部通过，可以当作基线，对比第三方中转站。"]],
        },
      ],
    },
  },

  domestic: {
    title: "国产模型中转站检测",
    capsule: [
      "支持 ",
      b("DeepSeek"),
      "、",
      b("Kimi"),
      "、",
      b("智谱 GLM"),
      "、",
      b("MiniMax"),
      "。通过 OpenAI 兼容协议（",
      code("POST /chat/completions"),
      "）检测中转站有没有 ",
      b("换成别家模型"),
      "、",
      b("改用量"),
      "、",
      b("截断流式"),
      "。免费，全程在你自己的浏览器里运行。",
    ],
    tier: {
      title: "协议级验证",
      body: ["能查出换了别家模型、用量造假和接口不合规；不能可靠区分同一家的不同型号（例如 flash 冒充 pro）。它不提供加密级模型真伪证明。"],
    },
  },
};

const CONTENT_EN: Record<Protocol, PageContent> = {
  anthropic: {
    title: "Is this Claude API relay the real thing?",
    capsule: [
      b("CodingPass"),
      " uses Claude's ",
      b("thinking signature check"),
      " (signed by Anthropic's servers; a relay can't fake it) plus 10 supporting checks to tell, ",
      b("in about a minute"),
      ", whether a relay passes Claude through for real or swaps in a stand-in such as Kiro, Amazon Q or Bedrock. Free, and it runs entirely in your own browser.",
    ],
    modelHint: "Click to see preset models; you can also type a relay's custom Claude model name.",
    notice: {
      title: "Now checking Claude Fable 5.2",
      body: "You can now check Fable 5.2, as well as Fable 5.1, Fable 5, Opus 5.5, Opus 5, Sonnet 5.5 and Haiku 5.5. Each run looks at the thinking signature, tool use and token usage, and can add a standard or 1M-token long-context probe, so you can tell whether a relay is really serving the latest Claude.",
      cta: "Check Fable 5.2",
      model: "claude-fable-5-2",
    },
    features: [
      {
        title: "Signature-level authenticity ⭐",
        body: ["Uses the server-side ", code("signature"), " field returned with Claude's thinking block — a relay running another model ", b("can't produce it"), ". This is the strongest signal."],
      },
      {
        title: "Field-level spec check",
        body: ["Checks ", code("input_tokens"), ", ", code("tool_use"), " IDs, the SSE event sequence and stream / non-stream consistency field by field against the official Anthropic API spec."],
      },
      {
        title: "History stays on your computer",
        body: ["Every run is saved to local history in your browser — review it or copy the JSON any time. ", b("Nothing is uploaded"), "."],
      },
    ],
    faq: {
      plainTag: true,
      items: [
        {
          q: ["What is the thinking signature, and why is it the gold standard?"],
          a: [
            [
              "When Claude thinks through a problem, ",
              b("Anthropic's servers stamp it with a cryptographic \"fingerprint\""),
              " — like an official seal on a parcel. Only Anthropic can make that seal, so a relay can't forge it. The extension checks for the seal: if the reply has no seal or a wrong one, it is ",
              b("not real Claude"),
              " — you may be getting a cheaper model.",
            ],
          ],
        },
        {
          q: ["How do I pick a Claude relay? Which signals mean it's reliable?"],
          a: [
            [
              "Three quick steps: ① run one check — ",
              b("85 or above"),
              " is usually fine, and 100 usually means a 1:1 pass-through of the official API; ② look for ",
              b("red \"Critical\" items"),
              " in the report — if there are any, it may be swapping models, so switch providers; ③ check again on other days — relays that ",
              b("score high consistently in your history"),
              " are more trustworthy. Cheap relays are often watered down; the score matters more than the price.",
            ],
          ],
        },
        {
          q: ["How do I catch Kiro / Amazon Q posing as Claude?"],
          a: [
            [
              "Some relays actually run Amazon's \"repackaged Claude\" (sold as Kiro or Amazon Q). Amazon's version ",
              b("drops Claude's thinking fingerprint"),
              " because it goes through a simplified interface. The extension sees no Anthropic seal and immediately concludes it is ",
              b("not real Claude"),
              ". In short, something a relay ",
              b("cannot forge"),
              " becomes the lie detector.",
            ],
          ],
        },
        {
          q: ["Does the extension record my API key?"],
          a: [
            [
              b("It never uploads it"),
              ". Requests go straight from your browser to the relay, not through any third-party server. The key is used only for this run; it is stored in this computer's browser only if you tick \"Remember key\". Records show a masked version (like sk-y7xU••••••0h). The code is open source, so you can audit it.",
            ],
          ],
        },
      ],
    },
  },

  openai: {
    title: "OpenAI / GPT relay check",
    capsule: [
      b("CodingPass"),
      " runs 8 Chat Completions protocol checks plus ",
      b("usage-field backend fingerprinting"),
      " to tell, ",
      b("in about a minute"),
      ", whether a relay passes GPT through for real or secretly forwards requests to a Claude / Gemini backend dressed up as OpenAI responses. Free, and it runs entirely in your own browser.",
    ],
    notice: {
      title: "Now checking GPT‑6.2 Astra and Sol",
      body: "GPT‑6.2 Astra and GPT‑6.2 Sol can now be checked: responses, tool calls, structured output, stream vs. non-stream consistency and token usage, plus an optional standard or extreme long-context check. If a relay requires GPT‑6 function calling to go through the Responses API, the extension switches over on its own. Older models such as GPT‑6 Astra are still supported.",
      cta: "Check GPT‑6.2",
      model: "gpt-6.2-astra",
    },
    tier: {
      title: "Behavior / protocol-level check",
      body: ["This check can't reliably tell a premium model from a cheaper one in disguise. It tests whether the relay follows the OpenAI Chat Completions spec, whether capabilities are intact, and whether usage matches the official response shape."],
    },
    features: [
      { title: "Chat Completions", body: ["Verifies ", code("chatcmpl-"), ", ", code("chat.completion"), ", choices, finish_reason, usage and the rest of the official response structure."] },
      { title: "Capabilities intact", body: ["Probes tool calls and JSON schema to catch relays that reduce the OpenAI protocol to a plain-text interface."] },
      { title: "Field differences", body: ["Records stream / non-stream consistency and the usage structure to spot common wrappers and protocol-adapter problems."] },
    ],
    faq: {
      items: [
        {
          q: ["I'm paying for GPT — how do I know the relay didn't swap in a cheaper model?"],
          a: [
            ["Look for fields that give it away. Official OpenAI responses contain only three token counters; if a relay quietly sends your request to a Claude backend and rewraps it as OpenAI, Anthropic's fields often leak through. When the extension finds such a field it flags a \"Critical\" problem and the verdict becomes \"clearly diluted\"."],
            [h("span", { class: "muted small" }, "In short: genuine GPT answers in OpenAI's own format; a lazy wrapper often shows traces of the other vendor.")],
          ],
        },
        {
          q: ["I scored 75 — why is the verdict still \"suspected dilution\"?"],
          a: [
            ["The score is only one dimension. The extension also looks for critical problems: even above the passing line, a single critical problem (like the leaked fields above) means the verdict can't be \"no dilution found\"."],
            ["Usually this means the API works and returns answers, but it may not be the model you think. For casual chat it may not matter; for coding or serious work, switch providers."],
          ],
        },
        {
          q: ["This key finds no GPT models — is the relay down?"],
          a: [
            ["Probably not. More likely ", b("this key doesn't include GPT models"), ". Many relays sell models by vendor — some customers buy Claude plans, others Gemini — and models you didn't buy won't work."],
            ["Click \"Fetch model list\" next to the model field. The extension checks which models this key can use; if there are no GPT models, it tells you how many Claude / Gemini / Chinese models it can use instead, so you can check them on the right page."],
          ],
        },
        {
          q: ["Why can't the OpenAI check \"guarantee\" authenticity like the Claude one?"],
          a: [
            ["Because OpenAI doesn't put a signature-grade anti-forgery mark in its responses. Claude has a server-side ", b("thinking signature"), " that a relay can't produce after swapping the model, so the Claude check can be very definite."],
            ["For OpenAI the check can only use indirect clues — does it behave like GPT, are the fields right, are capabilities complete — so it works at the \"", b("behavior / protocol level"), "\". It can tell you \"looks normal\" or \"looks suspicious\", but not prove it 100%. For a definite answer, check the same relay with a Claude model."],
          ],
        },
      ],
    },
  },

  gemini: {
    title: "Gemini API relay check",
    capsule: [
      b("CodingPass"),
      " probes Gemini relays over the OpenAI-compatible protocol (",
      code("POST /chat/completions"),
      ") with ",
      b("7 checks"),
      " covering protocol compliance, function calling, structured output, stream consistency and usage fields, with special handling for Gemini 3 / 4 ",
      b("thinking-by-default"),
      " models. Free, and it runs entirely in your own browser.",
    ],
    notice: {
      title: "Now checking Gemini 4 Neon and Hydrogen",
      body: "Gemini 4 Neon and Hydrogen can now be checked: responses, function calls, structured output, stream consistency and token usage. Thinking models spend tokens before they answer, so the probes leave headroom for that rather than misreading a cut-off reply.",
      cta: "Check Neon",
      model: "gemini-4-neon",
    },
    tier: {
      title: "Protocol-level check",
      body: [
        "This check verifies a Gemini relay's OpenAI-compatible implementation and does not provide cryptographic proof of the model. Google's official OpenAI-compatible endpoint is ",
        code("https://generativelanguage.googleapis.com/v1beta/openai"),
        "; third-party relays usually expose the same protocol at ",
        code("/v1"),
        ".",
      ],
    },
    features: [
      { title: "OpenAI-compatible protocol", body: ["Everything goes through ", code("POST /chat/completions"), ", covering Google's official ", code("/v1beta/openai"), " and the ", code("/v1"), " endpoint of most third-party relays."] },
      { title: "Key capabilities", body: ["Probes tool calls, strict JSON schema mode and stream / non-stream consistency to catch relays with missing capabilities or dropped parameters."] },
      { title: "Usage fields", body: ["Checks that ", code("usage.prompt_tokens / completion_tokens / total_tokens"), " are consistent and that streaming ", code("include_usage"), " is passed through honestly."] },
    ],
    faq: {
      items: [
        {
          q: ["Why do Gemini API relays often return model_not_found?"],
          a: [
            [
              "Three possibilities: ① the relay only proxies some Gemini models (many only have the 3.x / 4 preview series, not 2.5); ② spelling differences (",
              code("gemini-2.5-flash"),
              " vs ",
              code("models/gemini-2.5-flash"),
              "); ③ the model was retired. Before a run the extension sends a tiny preflight request and tells you right away if the model is unavailable; you can also click \"Fetch model list\" to see what the relay actually has.",
            ],
          ],
        },
        {
          q: ["What max_completion_tokens should I use for Gemini 3 / 4?"],
          a: [["You don't need to set it; the extension handles it. Gemini 3 / 4 think by default and spend dozens of reasoning tokens before writing text; if the cap is too small (< 32), thinking fills it and the response is an empty string with finish_reason=length. Every probe leaves enough room."]],
        },
        {
          q: ["Why not support Gemini's native ", code("/v1beta/models/X:generateContent"), " path?"],
          a: [["Almost all third-party Gemini relays expose only the OpenAI-compatible protocol, and Google also offers an OpenAI-compatible endpoint at ", code("/v1beta/openai"), ". Maintaining two separate sets of checks is costly and a translation layer can distort results, so the focus is on doing the OpenAI-compatible path well."]],
        },
        {
          q: ["Can I check Google's official Gemini API with it?"],
          a: [["Yes. Use ", code("https://generativelanguage.googleapis.com/v1beta/openai"), " as the base URL and an ", code("AIza..."), " key from Google AI Studio. The official endpoint should pass all 7 checks, which makes it a baseline to compare relays against."]],
        },
      ],
    },
  },

  domestic: {
    title: "Chinese-model relay check",
    capsule: [
      "Supports ",
      b("DeepSeek"),
      ", ",
      b("Kimi"),
      ", ",
      b("Zhipu GLM"),
      " and ",
      b("MiniMax"),
      ". Uses the OpenAI-compatible protocol (",
      code("POST /chat/completions"),
      ") to check whether a relay ",
      b("swaps in another vendor's model"),
      ", ",
      b("fakes usage"),
      " or ",
      b("truncates streams"),
      ". Free, and it runs entirely in your own browser.",
    ],
    tier: {
      title: "Protocol-level check",
      body: ["Catches another vendor's model behind the name, faked usage and non-compliant APIs; can't reliably tell models from the same vendor apart (e.g. flash served as pro). It does not provide cryptographic proof of the model."],
    },
  },
};

/** Page content in the current UI language. */
export function getContent(p: Protocol): PageContent {
  return pick(CONTENT_ZH[p], CONTENT_EN[p]);
}
