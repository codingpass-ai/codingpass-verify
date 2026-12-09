// Domestic (Chinese) model vendors: names, brands and response fingerprints.

export type VendorId = "deepseek" | "kimi" | "glm" | "minimax";

export interface Vendor {
  id: VendorId;
  label: string;
  /** Matches the vendor's own name in a self-introduction or model id. */
  brand: RegExp;
  officialBaseUrl: string;
  models: string[];
}

export const VENDORS: Vendor[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    brand: /deepseek|深度求索/i,
    officialBaseUrl: "https://api.deepseek.com",
    models: ["deepseek-v4-pro", "deepseek-flash"],
  },
  {
    id: "kimi",
    label: "Kimi",
    brand: /kimi|moonshot|月之暗面/i,
    officialBaseUrl: "https://api.moonshot.cn/v1",
    models: ["kimi-k3.1-pro", "kimi-k3"],
  },
  {
    id: "glm",
    label: "智谱 GLM",
    brand: /\bglm|chatglm|智谱|zhipu|z\.ai/i,
    officialBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: ["glm-5.3", "glm-5.3-flash"],
  },
  {
    id: "minimax",
    label: "MiniMax",
    brand: /minimax|稀宇|海螺|abab/i,
    officialBaseUrl: "https://api.minimaxi.com/v1",
    models: ["MiniMax-M3", "MiniMax-M3.1-Flash"],
  },
];

/** Brands that are not domestic vendors under test — any of them means a swapped model. */
export const OTHER_BRANDS: Array<[RegExp, string]> = [
  [/\bclaude\b|anthropic/i, "Claude / Anthropic"],
  [/\bchatgpt\b|\bopenai\b|\bgpt[-\s]?\d/i, "GPT / OpenAI"],
  [/\bgemini\b|\bbard\b|谷歌|\bgoogle\b/i, "Gemini / Google"],
  [/通义|千问|qwen|阿里云|alibaba/i, "通义千问"],
  [/豆包|\bdoubao\b|字节跳动|bytedance/i, "豆包"],
  [/文心|\bernie\b|百度/i, "文心一言"],
  [/混元|hunyuan|腾讯/i, "腾讯混元"],
  [/星火|讯飞|iflytek/i, "讯飞星火"],
  [/llama/i, "LLaMA"],
  [/mistral/i, "Mistral"],
  [/\bgrok\b|\bxai\b/i, "Grok"],
];

export function vendorById(id: string | undefined): Vendor | null {
  return VENDORS.find((v) => v.id === id) ?? null;
}

/** Infer the vendor from a (relay) model name, e.g. `deepseek-v4-pro`, `Pro/moonshot/kimi-k3`. */
export function vendorFromModel(model: string): Vendor | null {
  return VENDORS.find((v) => v.brand.test(model)) ?? null;
}

/** Brands found in a text that do not belong to `vendor` (other domestic vendors included). */
export function foreignBrands(text: string, vendor: Vendor): string[] {
  const hits = OTHER_BRANDS.filter(([re]) => re.test(text)).map(([, label]) => label);
  for (const v of VENDORS) if (v.id !== vendor.id && v.brand.test(text)) hits.push(v.label);
  return [...new Set(hits)];
}
