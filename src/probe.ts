// Pre-submission helpers: list the relay's models and check the chosen model
// answers at all. Ported from Veridrop web/probe.py (AGPL-3.0).

import { ApiError, getText } from "./core/http";
import { tr } from "./i18n";
import type { Protocol } from "./core/types";
import { errorMessage, isObject } from "./core/util";
import { PROTOCOLS } from "./protocols";
import { pickDefaultModel, sortByPreference } from "./protocols/types";
import { vendorFromModel } from "./protocols/domestic/vendors";

const PROBE_TIMEOUT_S = 8;

/** Heuristic only — relays may route a name elsewhere, which is what we test. */
export function classifyModel(id: string): Protocol | null {
  const s = id.trim().toLowerCase().replace(/^models\//, "");
  if (!s) return null;
  if (s.startsWith("claude") || s.includes("/claude")) return "anthropic";
  if (s.startsWith("gemini") || s.includes("/gemini")) return "gemini";
  if (/^(gpt-|o1|o3|o4|chatgpt|text-embedding-)/.test(s) || /^(openai\/|azure\/openai)/.test(s)) return "openai";
  if (vendorFromModel(s)) return "domestic";
  return null;
}

export interface ModelList {
  ok: boolean;
  error: string | null;
  supported: boolean;
  all: string[];
  byProtocol: Record<Protocol, string[]>;
  best: Record<Protocol, string | null>;
}

function emptyBuckets(): Record<Protocol, string[]> {
  return { anthropic: [], openai: [], gemini: [], domestic: [] };
}

export function extractModelIds(payload: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(payload)) items = payload;
  else if (isObject(payload)) {
    for (const k of ["data", "models"]) {
      if (Array.isArray(payload[k])) {
        items = payload[k];
        break;
      }
    }
  }
  const out: string[] = [];
  for (const it of items) {
    let id: string | null = null;
    if (typeof it === "string") id = it;
    else if (isObject(it)) id = ["id", "name", "model"].map((k) => it[k]).find((v) => typeof v === "string" && v) ?? null;
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** GET {base}/models, falling back to {base}/v1/models. */
export async function listModels(baseUrl: string, apiKey: string): Promise<ModelList> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  const urls = [`${base}/models`];
  if (!base.endsWith("/v1") && !base.endsWith("/v1beta/openai")) urls.push(`${base}/v1/models`);
  const headers = {
    authorization: `Bearer ${apiKey}`,
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  const fail = (error: string): ModelList => ({
    ok: false,
    error,
    supported: false,
    all: [],
    byProtocol: emptyBuckets(),
    best: { anthropic: null, openai: null, gemini: null, domestic: null },
  });

  let last: { status: number; text: string } | null = null;
  let payload: unknown = undefined;
  for (const url of urls) {
    try {
      last = await getText(url, headers, { timeoutS: PROBE_TIMEOUT_S });
    } catch (e) {
      return fail(`${tr("网络错误：", "Network error: ")}${errorMessage(e)}`);
    }
    if (last.status < 400) {
      try {
        payload = JSON.parse(last.text);
        break;
      } catch {
        continue;
      }
    }
    if (![403, 404, 405].includes(last.status)) break;
  }
  if (payload === undefined) {
    if (!last) return fail(tr("请求失败", "Request failed"));
    if (last.status === 401 || last.status === 403) return fail(`${tr("鉴权失败", "Authentication failed")} (HTTP ${last.status}): ${last.text.slice(0, 160)}`);
    if (last.status === 404) return { ...fail(tr("该中转站不提供 /models 列表，请手动填写模型名", "This relay has no /models list; type the model name yourself")), ok: true };
    return fail(last.status >= 400 ? `HTTP ${last.status}: ${last.text.slice(0, 160)}` : tr("响应不是有效 JSON", "The response is not valid JSON"));
  }
  const ids = extractModelIds(payload);
  const by = emptyBuckets();
  for (const id of ids) {
    const p = classifyModel(id);
    if (p) by[p].push(id);
  }
  const best = { anthropic: null, openai: null, gemini: null, domestic: null } as Record<Protocol, string | null>;
  for (const p of Object.keys(by) as Protocol[]) {
    best[p] = pickDefaultModel(PROTOCOLS[p].preferredDefaults, by[p]);
    by[p] = sortByPreference(PROTOCOLS[p].preferredDefaults, by[p]);
  }
  return { ok: true, error: null, supported: true, all: ids, byProtocol: by, best };
}

/** One minimal request through the protocol client. Returns an error text or null. */
export async function preflight(
  protocol: Protocol,
  baseUrl: string,
  apiKey: string,
  model: string,
  signal?: AbortSignal,
  vendor?: string,
): Promise<string | null> {
  try {
    await PROTOCOLS[protocol].preflight(baseUrl, apiKey, model, signal, { model, vendor });
    return null;
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    if (e instanceof ApiError) return `HTTP ${e.status}: ${e.body.slice(0, 280)}`;
    return errorMessage(e);
  }
}
