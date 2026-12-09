import type { Json, JsonObject } from "./types";

/** JSON integer (Python's `isinstance(v, int) and not isinstance(v, bool)`). */
export function isInt(v: Json): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

export function intOrNull(v: Json): number | null {
  return isInt(v) ? v : null;
}

export function isObject(v: Json): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function asObject(v: Json): JsonObject {
  return isObject(v) ? v : {};
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** Population standard deviation (Python statistics.pstdev). */
export function pstdev(xs: number[]): number {
  if (!xs.length) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length);
}

export function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * rapidfuzz.fuzz.ratio: normalized Indel similarity in [0, 100].
 * Indel distance = len(a) + len(b) - 2 * LCS(a, b).
 */
export function fuzzRatio(a: string, b: string): number {
  const total = a.length + b.length;
  if (total === 0) return 100;
  const lcs = lcsLength(a, b);
  return (100 * (2 * lcs)) / total;
}

function lcsLength(a: string, b: string): number {
  if (!a.length || !b.length) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  let cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/** Python repr-ish rendering used in issue labels. */
export function pyRepr(v: Json): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "string") return `'${v}'`;
  if (typeof v === "boolean") return v ? "True" : "False";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function typeName(v: Json): string {
  if (v === null || v === undefined) return "NoneType";
  if (Array.isArray(v)) return "list";
  if (typeof v === "object") return "dict";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  return typeof v;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const e = new Error(typeof reason === "string" ? reason : "aborted");
  e.name = "AbortError";
  return e;
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Collapse whitespace, lower-case and trim surrounding spaces/dots. */
export function normalizeText(value: string): string {
  return value.toLowerCase().split(/\s+/).filter(Boolean).join(" ").replace(/^[ .]+|[ .]+$/g, "");
}

/** Cancellation must propagate; detectors turn every other failure into a result. */
export function rethrowAbort(e: unknown): void {
  if (e instanceof Error && e.name === "AbortError") throw e;
}

/**
 * Bidirectional match where the longer name may only add a date-style
 * snapshot suffix. `claude-opus-5-5` vs `claude-opus-5` or `gpt-5-4` vs
 * `gpt-5-4-mini` are different models — exactly the swap a diluted relay makes.
 */
export function sameModelAllowingSnapshot(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (!long.startsWith(short + "-") && !long.startsWith(short + "@")) return false;
  const rest = long.slice(short.length + 1);
  return /^(\d{8}|\d{4}-\d{2}-\d{2}|\d{3}|\d{2}-\d{4}|latest)$/.test(rest);
}

/** Drop a leading <think>…</think> block (some models, e.g. MiniMax, put reasoning inline in content). */
export function stripThink(text: string): string {
  return text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "");
}
