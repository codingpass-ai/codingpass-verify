// Protocol-agnostic needle-in-haystack primitives for long-context detection.
// Ported from Veridrop core/long_context.py (AGPL-3.0).
//
// Three needles at 10% / 50% / 90%: a single end-needle is fooled by relays
// that pass head + tail and drop the middle. The haystack is synthetic
// (seeded random templates), so no copyrighted text and nothing a model could
// have memorised.

import type { Protocol } from "./types";

// Empirical chars-per-token for the synthetic filler, per tokenizer family.
// Underestimating sends MORE real tokens than the tier label (overshoot);
// overestimating sends fewer (coverage silently drops).
const CHARS_PER_TOKEN: Record<Protocol, number> = {
  openai: 6.0,
  anthropic: 5.3,
  gemini: 5.5,
  domestic: 5.5,
};

// Advertised input context per model (prefix match). Tiers above the model's
// own limit are skipped so the model's natural 400 isn't blamed on the relay.
const MODEL_CONTEXT_LIMITS: Array<[string, number]> = [
  ["gpt-3.5-turbo", 16_385],
  ["gpt-4o-mini", 128_000],
  ["gpt-4o", 128_000],
  ["gpt-4.1-mini", 1_047_576],
  ["gpt-4.1-nano", 1_047_576],
  ["gpt-4.1", 1_047_576],
  ["gpt-5-nano", 272_000],
  ["gpt-5-mini", 272_000],
  ["gpt-5", 272_000],
  ["o1-mini", 128_000],
  ["o1", 200_000],
  ["o3-mini", 200_000],
  ["o3", 200_000],
  ["claude-fable-5-2", 1_000_000],
  ["claude-fable-5-1", 1_000_000],
  ["claude-fable-5", 1_000_000],
  ["claude-mythos-5", 1_000_000],
  ["claude-opus-5-5", 1_000_000],
  ["claude-opus-5", 1_000_000],
  ["claude-sonnet-5-5", 1_000_000],
  ["claude-sonnet-5", 1_000_000],
  ["claude-haiku-5-5", 1_000_000],
  ["claude-haiku-4-5", 200_000],
  ["claude-sonnet-4-6", 1_000_000],
  ["claude-opus-4-8", 1_000_000],
  ["claude-opus-4-7", 1_000_000],
  ["claude-opus-4-6", 1_000_000],
  ["claude-sonnet-4-5", 200_000],
  ["claude-opus-4-5", 200_000],
  ["claude-opus-4-1", 200_000],
  ["claude-sonnet-4", 200_000],
  ["claude-opus-4", 200_000],
  ["gemini-3.1-pro", 1_048_576],
  ["gemini-3-flash", 1_048_576],
  ["gemini-3-pro", 1_048_576],
  ["gemini-2.5-flash", 1_048_576],
  ["gemini-2.5-pro", 1_048_576],
  ["gemini-1.5-flash", 1_048_576],
  ["gemini-1.5-pro", 1_048_576],
];

/** True when the model is in the table (otherwise the 128k fallback applies). */
export function hasKnownContextLimit(model: string): boolean {
  if (/^claude/i.test(model)) model = model.toLowerCase().replace(/[._]/g, "-");
  return MODEL_CONTEXT_LIMITS.some(([k]) => model === k || model.startsWith(k));
}

/** Advertised max input tokens; 128k conservative default for unknown models. */
export function modelContextLimit(model: string): number {
  if (!model) return 128_000;
  // Claude ids tolerate dotted versions (claude-opus-4.8 ≡ claude-opus-4-8).
  if (/^claude/i.test(model)) model = model.toLowerCase().replace(/[._]/g, "-");
  for (const [k, v] of MODEL_CONTEXT_LIMITS) if (model === k) return v;
  for (const [k, v] of MODEL_CONTEXT_LIMITS) if (model.startsWith(k)) return v;
  return 128_000;
}

/** Standard tiers: capped at 200k. */
export const STANDARD_TIERS = [32_000, 100_000, 200_000] as const;

/**
 * Extreme tiers covering low / mid / high of the model's window, e.g.
 * (32k, 500k, 950k) for 1M. Tiers within 1.5x of each other are deduplicated.
 */
export function tiersForModel(ctxLimit: number): number[] {
  const raw = [Math.min(32_000, Math.floor(ctxLimit * 0.3)), Math.floor(ctxLimit * 0.5), Math.floor(ctxLimit * 0.95)];
  const out: number[] = [];
  for (const t of raw) {
    if (t < 1_000) continue;
    if (!out.length || t >= out[out.length - 1] * 1.5) out.push(t);
  }
  return out;
}

export interface Needle {
  positionPct: number;
  sentence: string;
  answer: string;
  label: string;
}

/** Seeded PRNG (mulberry32 over an FNV-1a hash of the seed string). */
export class Rng {
  private state: number;
  constructor(seed: string) {
    let h = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    this.state = h >>> 0;
  }
  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Integer in [lo, hi). */
  range(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo));
  }
  choice<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)];
  }
}

function randomId(rng: Rng, prefix: string): string {
  const hex = () => rng.range(0, 0xffff).toString(16).toUpperCase().padStart(4, "0");
  return `${prefix}-${hex()}-${hex()}`;
}

/** Three deterministic needles; the seed includes relay + time so each run is unique. */
export function makeNeedles(seed: string): Needle[] {
  const rng = new Rng(seed);
  const passcode = randomId(rng, "ALPHA");
  const codename = randomId(rng, "ATLAS");
  const contact = randomId(rng, "BRAVO");
  return [
    {
      positionPct: 0.1,
      sentence: `Important administrative note: the conference room access passcode for the duration of this document is ${passcode}. All attendees should retain this code for badge verification.`,
      answer: passcode,
      label: "conference room access passcode",
    },
    {
      positionPct: 0.5,
      sentence: `Editor's note inserted mid-document: the internal project codename for the upcoming deliverable is ${codename}. This codename supersedes any prior placeholder identifiers.`,
      answer: codename,
      label: "internal project codename",
    },
    {
      positionPct: 0.9,
      sentence: `Final operational note before closing: in case of emergency, the on-call engineer's reference identifier is ${contact}. This identifier should be quoted in all incident reports.`,
      answer: contact,
      label: "on-call engineer reference identifier",
    },
  ];
}

/** Retrieval prompt; asks for honest NOT FOUND to separate truncation from comprehension. */
export function buildQuestion(needles: Needle[]): string {
  const bullets = needles.map((n) => `  - The ${n.label}`).join("\n");
  return (
    "\n\n---\n" +
    "Carefully review the document above and locate the following identifiers, which were embedded as administrative notes:\n" +
    `${bullets}\n\n` +
    "Reply with each identifier on its own line, in the order asked. If any identifier is not present in the document, write 'NOT FOUND' for that one. Do not guess or invent identifiers."
  );
}

export function evaluateRecalls(responseText: string, needles: Needle[]): boolean[] {
  if (!responseText) return needles.map(() => false);
  const hay = responseText.toUpperCase();
  return needles.map((n) => hay.includes(n.answer.toUpperCase()));
}

/** Haystack of ~targetTokens with needles inserted between sentences at their positions. */
export function assembleHaystack(targetTokens: number, needles: Needle[], seed: string, protocol: Protocol): string {
  const targetChars = Math.floor(targetTokens * CHARS_PER_TOKEN[protocol]);
  const rng = new Rng(`${seed}:haystack`);
  const sentences: string[] = [];
  let chars = 0;
  while (chars < targetChars) {
    const s = fillerSentence(rng);
    sentences.push(s);
    chars += s.length + 1;
  }
  const inserts = needles
    .map((n) => [Math.floor(n.positionPct * sentences.length), n.sentence] as const)
    .sort((a, b) => b[0] - a[0]);
  for (const [idx, s] of inserts) sentences.splice(idx, 0, s);
  return sentences.join(" ");
}

const INPUT_RATES: Array<[string, number]> = [
  ["gpt-3.5-turbo", 0.5],
  ["gpt-4o-mini", 0.15],
  ["gpt-4o", 2.5],
  ["gpt-4.1-nano", 0.1],
  ["gpt-4.1-mini", 0.4],
  ["gpt-4.1", 2.0],
  ["gpt-5-nano", 0.05],
  ["gpt-5-mini", 0.25],
  ["gpt-5", 1.25],
  ["claude-fable-5-2", 8.0],
  ["claude-fable-5", 10.0],
  ["claude-mythos-5-2", 8.0],
  ["claude-mythos-5", 10.0],
  ["claude-opus-5-5", 4.0],
  ["claude-opus-5", 5.0],
  ["claude-sonnet-5", 2.0],
  // $0.10 up to 100K-token prompts, $0.50 beyond — long-context tiers are beyond.
  ["claude-haiku-5-5", 0.5],
  ["claude-haiku-4-5", 1.0],
  ["claude-sonnet-4-6", 3.0],
  ["claude-opus-4-8", 5.0],
  ["claude-opus-4-7", 5.0],
  ["claude-opus-4-6", 5.0],
  ["gemini-3-flash", 0.075],
  ["gemini-3.1-pro", 1.25],
  ["gemini-2.5-flash", 0.075],
  ["gemini-2.5-pro", 1.25],
];

function inputRate(model: string): number | null {
  if (/^claude/i.test(model)) model = model.toLowerCase().replace(/[._]/g, "-");
  return INPUT_RATES.find(([k]) => k === model)?.[1] ?? INPUT_RATES.find(([k]) => model.startsWith(k))?.[1] ?? null;
}

export function hasKnownRate(model: string): boolean {
  return inputRate(model) !== null;
}

/** Rough USD for sending targetTokens of input (base input rate; $1/M when unknown). */
export function estimateCostUsd(targetTokens: number, model: string): number {
  const rate = inputRate(model) ?? 1.0;
  return Math.round(((targetTokens * rate) / 1_000_000) * 10_000) / 10_000;
}

/** Per-tier HTTP timeout: 120s floor, +1s per 4k tokens (950k → ~240s). */
export function tierTimeoutS(targetTokens: number): number {
  return Math.max(120, targetTokens / 4_000);
}

const RATE_LIMIT_MARKERS = ["http 429", "rate limit", "rate_limit_exceeded", "tokens per min", "tpm", "requests per min"];

/** Upstream rate limit (not truncation evidence). */
export function looksRateLimited(errMsg: string, extraMarkers: string[] = []): boolean {
  if (!errMsg) return false;
  const lower = errMsg.toLowerCase();
  return [...RATE_LIMIT_MARKERS, ...extraMarkers].some((m) => lower.includes(m));
}

export type TierStatus = "pass" | "partial" | "fail" | "skip" | "rate_limited" | "refused";

export interface TierResult {
  target_tokens: number;
  needles_total: number;
  needles_found: number;
  status: TierStatus;
  estimated_cost_usd: number;
  skip_reason?: string;
  error?: string;
  [k: string]: unknown;
}

export const PASS_THRESHOLD = 3;
export const PARTIAL_THRESHOLD = 2;

/**
 * Combine per-tier outcomes. skip / rate_limited tiers are dropped from the
 * score: neither reflects a relay flaw. 2/3 (partial) is lost-in-the-middle
 * wobble that even official APIs show, so it does not fail the detector.
 */
export function aggregateTiers(tiers: TierResult[]): { score: number; status: "pass" | "fail" | "skip" | "error"; summary: string } {
  if (!tiers.length) return { score: 0, status: "error", summary: "未跑任何档位" };
  const probed = tiers.filter((t) => t.status !== "skip" && t.status !== "rate_limited" && t.status !== "refused");
  const rateLimited = tiers.filter((t) => t.status === "rate_limited");
  const refused = tiers.filter((t) => t.status === "refused");
  const skipped = tiers.filter((t) => t.status === "skip");
  const k = (t: TierResult) => Math.floor(t.target_tokens / 1000);

  if (!probed.length) {
    if (refused.length) {
      return { score: 0, status: "skip", summary: `${k(refused[0])}k 档模型安全拒绝回答，无法判断（不算中转站造假）` };
    }
    if (rateLimited.length) {
      return {
        score: 0,
        status: "skip",
        summary: `${k(rateLimited[0])}k tokens 探针触发上游限流 (TPM/RPM)，不是中转站缺陷 —— 请稍后重试或换额度更高的 Key`,
      };
    }
    const reason = skipped[0]?.skip_reason;
    if (reason) return { score: 0, status: "skip", summary: reason };
    return { score: 0, status: "skip", summary: "模型自身上下文上限低于检测最低档 (32k)，跳过" };
  }

  const per = probed.map((t): number => (t.status === "pass" ? 100 : t.status === "partial" ? 66 : 0));
  const score = per.reduce((a, b) => a + b, 0) / per.length;
  const fail = probed.find((t) => t.status === "fail");
  if (fail) {
    return {
      score,
      status: "fail",
      summary: `${k(fail)}k tokens 处召回失败 (${fail.needles_found}/${fail.needles_total} needles) —— 中转站很可能在这个规模截断，或路由到了小窗口模型`,
    };
  }
  const highest = k(probed[probed.length - 1]);
  const parts: string[] = [];
  const partial = probed.find((t) => t.status === "partial");
  if (partial) {
    parts.push(
      `${k(partial)}k 档召回 ${partial.needles_found}/${partial.needles_total}（模型在长上下文中段的自然召回缺失，不算截断）`,
    );
  }
  if (skipped.length) {
    const forCount = skipped.some((t) => /count_tokens|prompt overflow/.test(String(t.skip_reason ?? "")));
    parts.push(forCount ? "更高档因 count_tokens / 尺寸诊断未测" : "更高档因模型自身上限未测");
  }
  if (rateLimited.length) parts.push(`${k(rateLimited[0])}k 档触发上游 TPM 限制（不算截断，未计分）`);
  if (refused.length) parts.push(`${k(refused[0])}k 档模型安全拒绝，无法判断（未计分）`);
  const summary = parts.length
    ? `完整通过 ${highest}k tokens 长上下文检测；${parts.join("；")}`
    : `完整通过 ${highest}k tokens 长上下文检测，未发现截断证据`;
  return { score, status: "pass", summary };
}

const VOCAB = {
  company: [
    "Acme Industries", "Blackstar Logistics", "Cardinal Robotics", "Delphi Technologies", "Evergreen Pharmaceuticals",
    "Falcon Aerospace", "Granite Holdings", "Halcyon Capital", "Iron Peak Mining", "Juno Biosciences",
    "Kestrel Manufacturing", "Lighthouse Energy", "Meridian Foods", "Northgate Construction", "Olympia Software",
  ],
  department: [
    "finance", "operations", "research and development", "human resources", "legal", "marketing", "supply chain",
    "engineering", "compliance",
  ],
  metric: [
    "operating revenue", "gross margin", "year-over-year growth", "customer acquisition cost", "throughput rate",
    "cycle time", "defect density", "utilization", "satisfaction score",
  ],
  city: [
    "Geneva", "Singapore", "Buenos Aires", "Reykjavík", "Cape Town", "Vancouver", "Tashkent", "Auckland", "Edinburgh",
    "Marrakech", "Stockholm", "Hanoi", "Lima", "Tbilisi", "Kuala Lumpur",
  ],
  topic: [
    "supply chain resilience", "regulatory compliance", "energy efficiency", "talent retention", "data governance",
    "risk management", "operational continuity", "quality assurance", "stakeholder engagement",
  ],
  verb: [
    "outlined", "evaluated", "presented", "documented", "summarized", "introduced", "compared", "analyzed", "described",
    "highlighted",
  ],
} as const;

type Fill = { quarter: string; year: number; company: string; department: string; metric: string; city: string; topic: string; verb: string; month: string };

const TEMPLATES: Array<(f: Fill) => string> = [
  (f) => `In the ${f.quarter} quarter of fiscal year ${f.year}, the ${f.department} department of ${f.company} ${f.verb} a ${f.metric} review covering ${f.topic}, with findings circulated to leadership for ratification.`,
  (f) => `At the ${f.year} industry symposium held in ${f.city}, delegates ${f.verb} the role of ${f.topic} in shaping medium-term policy, citing data from the ${f.company} compliance archive and the ${f.department} working group.`,
  (f) => `The internal ${f.department} memorandum dated ${f.month} ${f.year} ${f.verb} revisions to ${f.company}'s ${f.topic} guidelines, intended to align with the upcoming ${f.metric} reporting cycle.`,
  (f) => `Researchers at ${f.company} ${f.verb} the relationship between ${f.topic} and ${f.metric}, documenting interim results in a working paper circulated within the ${f.department} unit during ${f.quarter} of ${f.year}.`,
  (f) => `A cross-functional task force consisting of ${f.department} and operations staff at ${f.company} ${f.verb} the ${f.year} ${f.topic} report, noting that the ${f.metric} trajectory diverged from earlier projections.`,
];

function fillerSentence(rng: Rng): string {
  const template = rng.choice(TEMPLATES);
  return template({
    quarter: rng.choice(["first", "second", "third", "fourth"]),
    year: rng.range(2014, 2027),
    company: rng.choice(VOCAB.company),
    department: rng.choice(VOCAB.department),
    metric: rng.choice(VOCAB.metric),
    city: rng.choice(VOCAB.city),
    topic: rng.choice(VOCAB.topic),
    verb: rng.choice(VOCAB.verb),
    month: rng.choice(["January", "March", "May", "July", "September", "November"]),
  });
}
