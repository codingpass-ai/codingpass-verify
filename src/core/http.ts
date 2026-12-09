// Minimal HTTP + SSE helpers on top of fetch.

import { abortError, errorMessage } from "./util";
import type { JsonObject } from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly headers: Headers | null,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`);
    this.name = "ApiError";
  }
}

/** Network failure or per-request timeout — retryable, unlike user cancellation. */
export class TransportError extends Error {
  constructor(message: string, readonly timeout: boolean) {
    super(message);
    this.name = timeout ? "TimeoutError" : "NetworkError";
  }
}

export interface RequestOptions {
  timeoutS: number;
  /** Run-level cancellation (user pressed stop / overall timeout). */
  signal?: AbortSignal;
}

/**
 * One HTTP exchange with a timeout that covers the whole exchange, including
 * reading a streamed body. Call `close()` once the body has been consumed.
 */
class Exchange {
  private readonly ctrl = new AbortController();
  private timedOut = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly onOuterAbort = () => this.ctrl.abort(this.outer!.reason);

  constructor(
    private readonly timeoutS: number,
    private readonly outer?: AbortSignal,
  ) {
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.ctrl.abort();
    }, timeoutS * 1000);
    outer?.addEventListener("abort", this.onOuterAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.ctrl.signal;
  }

  close(): void {
    clearTimeout(this.timer);
    this.outer?.removeEventListener("abort", this.onOuterAbort);
  }

  /** Map a fetch/body-read failure to TransportError / AbortError. */
  wrap(e: unknown): unknown {
    if (this.timedOut) return new TransportError(`请求超时 (${this.timeoutS}s)`, true);
    if (this.outer?.aborted) return abortError(this.outer);
    if (e instanceof TypeError) return new TransportError(`网络错误: ${errorMessage(e)}`, false);
    return e;
  }
}

async function open(url: string, init: RequestInit, opts: RequestOptions): Promise<{ resp: Response; ex: Exchange }> {
  if (opts.signal?.aborted) throw abortError(opts.signal);
  const ex = new Exchange(opts.timeoutS, opts.signal);
  try {
    const resp = await fetch(url, { ...init, signal: ex.signal, credentials: "omit", cache: "no-store" });
    return { resp, ex };
  } catch (e) {
    ex.close();
    throw ex.wrap(e);
  }
}

export interface JsonResponse {
  json: JsonObject;
  headers: Headers;
  latencyMs: number;
}

/** POST a JSON body, return the parsed JSON object. Throws ApiError on HTTP >= 400. */
export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: JsonObject,
  opts: RequestOptions,
): Promise<JsonResponse> {
  const start = performance.now();
  const { resp, ex } = await open(url, { method: "POST", headers, body: JSON.stringify(body) }, opts);
  let text: string;
  try {
    text = await resp.text();
  } catch (e) {
    throw ex.wrap(e);
  } finally {
    ex.close();
  }
  const latencyMs = Math.round(performance.now() - start);
  if (resp.status >= 400) throw new ApiError(resp.status, text, resp.headers);
  return { json: parseJsonObject(text, resp), headers: resp.headers, latencyMs };
}

/** GET, return status + raw text (used by the /models probe). */
export async function getText(
  url: string,
  headers: Record<string, string>,
  opts: RequestOptions,
): Promise<{ status: number; text: string; headers: Headers }> {
  const { resp, ex } = await open(url, { method: "GET", headers }, opts);
  try {
    return { status: resp.status, text: await resp.text(), headers: resp.headers };
  } catch (e) {
    throw ex.wrap(e);
  } finally {
    ex.close();
  }
}

/**
 * POST a JSON body and yield the response body line by line (for SSE).
 * `onHeaders` fires once before the first line.
 */
export async function* postStreamLines(
  url: string,
  headers: Record<string, string>,
  body: JsonObject,
  opts: RequestOptions,
  onHeaders?: (h: Headers) => void,
): AsyncGenerator<string> {
  const { resp, ex } = await open(url, { method: "POST", headers, body: JSON.stringify(body) }, opts);
  try {
    if (resp.status >= 400) {
      let text = "";
      try {
        text = await resp.text();
      } catch (e) {
        throw ex.wrap(e);
      }
      throw new ApiError(resp.status, text, resp.headers);
    }
    onHeaders?.(resp.headers);
    if (!resp.body) return;
    try {
      yield* iterLines(resp.body);
    } catch (e) {
      throw ex.wrap(e);
    }
  } finally {
    ex.close();
  }
}

function parseJsonObject(text: string, resp: Response): JsonObject {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ApiError(resp.status, `响应不是合法 JSON: ${text.slice(0, 300)}`, resp.headers);
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new ApiError(resp.status, `响应不是 JSON 对象: ${text.slice(0, 300)}`, resp.headers);
  }
  return v as JsonObject;
}

/** Split a byte stream into lines (handles \n, \r\n and \r). */
export async function* iterLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.search(/\r\n|\n|\r/)) !== -1) {
        // A lone trailing \r might be the first half of a \r\n split across chunks.
        if (buf[idx] === "\r" && idx === buf.length - 1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + (buf.startsWith("\r\n", idx) ? 2 : 1));
        yield line;
      }
    }
    buf += decoder.decode();
    if (buf.endsWith("\r")) buf = buf.slice(0, -1);
    if (buf) yield buf;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // already closed
    }
  }
}

export interface SseEvent {
  event: string | null;
  /** Joined `data:` lines; null when the block had no data line. */
  data: string | null;
}

/** Generic SSE splitter: one event per blank-line-terminated block. */
export async function* iterSse(lines: AsyncIterable<string>): AsyncGenerator<SseEvent> {
  let event: string | null = null;
  let data: string[] = [];
  let hasData = false;
  for await (const line of lines) {
    if (line === "") {
      if (event !== null || hasData) yield { event, data: hasData ? data.join("\n") : null };
      event = null;
      data = [];
      hasData = false;
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^\s+/, ""));
      hasData = true;
    }
  }
  if (event !== null || hasData) yield { event, data: hasData ? data.join("\n") : null };
}
