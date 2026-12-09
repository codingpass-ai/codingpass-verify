// OpenAI Chat Completions client (also used for Gemini's OpenAI-compatible
// endpoint). Ported from Veridrop protocols/openai/client.py and
// protocols/gemini/client.py (AGPL-3.0).

import { ApiError, iterSse, postJson, postStreamLines } from "../../core/http";
import type { PassiveDetector } from "../../core/detector";
import { Throttle, type CallResult } from "../../core/throttle";
import { emptyUsage, type JsonObject, type UsageMetrics } from "../../core/types";
import { asObject, isInt, isObject, stripThink } from "../../core/util";

export const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
export const MAX_RETRIES = 3;

export interface ChatClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutS: number;
  maxConcurrent: number;
  passives: PassiveDetector[];
  signal: AbortSignal;
  /** Strip `temperature` for models that reject it (OpenAI reasoning tiers). */
  sanitize?: (body: JsonObject) => JsonObject;
  /**
   * Gemini flavour: also broadcast a synthesized non-stream response for each
   * stream so passive detectors see all traffic.
   */
  broadcastStreams: boolean;
}

export type StreamChunk = JsonObject & { _done?: boolean; _parse_error?: boolean; _raw?: string };

export interface CreateOptions {
  /** Per-request timeout override (long-context probes). */
  timeoutS?: number;
}

function chatUsage(resp: JsonObject): UsageMetrics | null {
  const usage = resp.usage;
  if (!isObject(usage)) return null;
  const u = emptyUsage();
  if (isInt(usage.prompt_tokens)) u.inputTokens = usage.prompt_tokens;
  if (isInt(usage.completion_tokens)) u.outputTokens = usage.completion_tokens;
  return u;
}

export class ChatClient {
  readonly throttle: Throttle;
  private readonly headers: Record<string, string>;
  /**
   * Learned from 400s during the run, so unknown / newer models still get
   * probed: some reject `temperature`, some only understand `max_tokens`.
   */
  private dropTemperature = false;
  private useMaxTokens = false;

  constructor(private readonly opts: ChatClientOptions) {
    this.headers = {
      authorization: `Bearer ${opts.apiKey}`,
      "content-type": "application/json",
    };
    this.throttle = new Throttle({
      maxConcurrent: opts.maxConcurrent,
      maxRetries: MAX_RETRIES,
      retryableStatus: RETRYABLE_STATUS,
      passives: opts.passives,
      signal: opts.signal,
      usageOf: chatUsage,
    });
  }

  get baseUrl(): string {
    return this.opts.baseUrl;
  }

  private prepare(body: JsonObject): JsonObject {
    let copy = { ...body };
    if (this.opts.sanitize) copy = this.opts.sanitize(copy);
    if (this.dropTemperature) delete copy.temperature;
    if (this.useMaxTokens && copy.max_completion_tokens !== undefined) {
      copy.max_tokens = copy.max_completion_tokens;
      delete copy.max_completion_tokens;
    }
    return copy;
  }

  /** On a 400 that names a parameter we can adapt, remember it and return true (retry). */
  private adaptTo(e: unknown, req: JsonObject): boolean {
    if (!(e instanceof ApiError) || e.status !== 400) return false;
    // Concurrent requests may all hit the 400; each retries once without the
    // parameter (the retried body no longer has it, so this can't loop).
    if (req.temperature !== undefined && /temperature/i.test(e.body)) {
      this.dropTemperature = true;
      return true;
    }
    if (req.max_completion_tokens !== undefined && /max_completion_tokens/i.test(e.body)) {
      this.useMaxTokens = true;
      return true;
    }
    return false;
  }

  /** Raw single request, no throttle (used by preflight). */
  async rawCreate(body: JsonObject, opts: CreateOptions = {}): Promise<CallResult> {
    for (;;) {
      const req = this.prepare(body);
      delete req.stream;
      try {
        const r = await postJson(`${this.opts.baseUrl}/chat/completions`, this.headers, req, {
          timeoutS: opts.timeoutS ?? this.opts.timeoutS,
          signal: this.opts.signal,
        });
        return { req, resp: r.json, headers: r.headers, latencyMs: r.latencyMs };
      } catch (e) {
        if (!this.adaptTo(e, req)) throw e;
      }
    }
  }

  async chatCompletionsCreate(body: JsonObject, opts: CreateOptions = {}): Promise<CallResult> {
    return this.throttle.call(() => this.rawCreate(body, opts), true, opts.timeoutS === undefined);
  }

  /**
   * POST /responses (OpenAI Responses API). Used where a model only supports
   * function calling there (GPT-6 family). Not broadcast: passive detectors
   * validate the Chat Completions shape.
   */
  async responsesCreate(body: JsonObject): Promise<CallResult> {
    return this.throttle.call(async () => {
      const req = { ...body };
      if (this.dropTemperature) delete req.temperature;
      const r = await postJson(`${this.opts.baseUrl}/responses`, this.headers, req, {
        timeoutS: this.opts.timeoutS,
        signal: this.opts.signal,
      });
      return { req, resp: r.json, headers: r.headers, latencyMs: r.latencyMs };
    }, false);
  }

  /** Yields (chunk, elapsedMs). Records TTFT and absorbs the final usage chunk. */
  async *chatCompletionsStream(body: JsonObject): AsyncGenerator<[StreamChunk, number]> {
    const release = await this.throttle.acquireStreamSlot();
    const start = performance.now();
    let usage: JsonObject | null = null;
    let ttftRecorded = false;
    const chunks: JsonObject[] = [];
    let req = this.prepare({ ...body, stream: true });
    try {
      for (;;) {
        let yielded = false;
        try {
          const lines = postStreamLines(`${this.opts.baseUrl}/chat/completions`, this.headers, req, {
            timeoutS: this.opts.timeoutS,
            signal: this.opts.signal,
          });
          for await (const ev of iterSse(lines)) {
            if (ev.data === null) continue;
            const chunk = parseChunk(ev.data);
            const elapsed = Math.round(performance.now() - start);
            if (!chunk._done && !chunk._parse_error) {
              if (!ttftRecorded && chunkHasTextDelta(chunk)) {
                this.throttle.ttftSamplesMs.push(elapsed);
                ttftRecorded = true;
              }
              if (isObject(chunk.usage)) usage = chunk.usage;
              chunks.push(chunk);
            }
            yielded = true;
            yield [chunk, elapsed];
          }
          return;
        } catch (e) {
          if (yielded || !this.adaptTo(e, req)) throw e;
          req = this.prepare({ ...body, stream: true });
        }
      }
    } finally {
      release();
      if (usage) this.throttle.absorb(chatUsage({ usage }));
      if (this.opts.broadcastStreams && chunks.length) {
        this.throttle.broadcast(req, synthesizeStreamResponse(chunks, usage), new Headers(), Math.round(performance.now() - start));
      }
    }
  }
}

function parseChunk(payload: string): StreamChunk {
  if (payload.trim() === "[DONE]") return { _done: true };
  try {
    const v = JSON.parse(payload);
    return isObject(v) ? v : { _raw: payload, _parse_error: true };
  } catch {
    return { _raw: payload, _parse_error: true };
  }
}

function chunkHasTextDelta(chunk: JsonObject): boolean {
  if (!Array.isArray(chunk.choices)) return false;
  return chunk.choices.some((c: unknown) => isObject(c) && isObject(c.delta) && !!c.delta.content);
}

/** Reduce a stream into one Chat Completions-shaped object (for passive detectors). */
export function synthesizeStreamResponse(chunks: JsonObject[], finalUsage: JsonObject | null): JsonObject {
  const head = chunks[0] ?? {};
  const text: string[] = [];
  let finish: unknown = null;
  for (const chunk of chunks) {
    const first = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!isObject(first)) continue;
    const content = asObject(first.delta).content;
    if (typeof content === "string") text.push(content);
    if (first.finish_reason !== null && first.finish_reason !== undefined) finish = first.finish_reason;
  }
  const out: JsonObject = {
    id: head.id ?? null,
    object: "chat.completion",
    model: head.model ?? null,
    created: head.created ?? null,
    choices: [{ index: 0, message: { role: "assistant", content: text.join("") }, finish_reason: finish }],
  };
  if (finalUsage) out.usage = finalUsage;
  return out;
}

// ---- response accessors shared by chat detectors ----

export function messageText(resp: JsonObject): string {
  const first = Array.isArray(resp.choices) ? resp.choices[0] : null;
  if (!isObject(first) || !isObject(first.message)) return "";
  const c = first.message.content;
  return typeof c === "string" ? stripThink(c) : "";
}

export function finishReason(resp: JsonObject): unknown {
  const first = Array.isArray(resp.choices) ? resp.choices[0] : null;
  return isObject(first) ? (first.finish_reason ?? null) : null;
}

export function toolCalls(resp: JsonObject): JsonObject[] {
  const first = Array.isArray(resp.choices) ? resp.choices[0] : null;
  const calls = isObject(first) && isObject(first.message) ? first.message.tool_calls : null;
  return Array.isArray(calls) ? calls.filter(isObject) : [];
}

export function usageOf(resp: JsonObject): JsonObject {
  return isObject(resp.usage) ? resp.usage : {};
}

export interface CollectedStream {
  text: string;
  usage: JsonObject | null;
  finishReason: unknown;
  chunkCount: number;
  error: string | null;
}

/** Drain a chat stream; errors are captured, not thrown (except cancellation). */
export async function collectStream(client: ChatClient, body: JsonObject): Promise<CollectedStream> {
  const parts: string[] = [];
  let usage: JsonObject | null = null;
  let finish: unknown = null;
  let chunkCount = 0;
  try {
    for await (const [chunk] of client.chatCompletionsStream(body)) {
      chunkCount++;
      if (chunk._done || chunk._parse_error) continue;
      if (isObject(chunk.usage)) usage = chunk.usage;
      if (!Array.isArray(chunk.choices)) continue;
      for (const choice of chunk.choices) {
        if (!isObject(choice)) continue;
        if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason;
        const content = asObject(choice.delta).content;
        if (typeof content === "string") parts.push(content);
      }
    }
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    return { text: "", usage: null, finishReason: null, chunkCount, error: e instanceof Error ? e.message : String(e) };
  }
  return { text: stripThink(parts.join("")), usage, finishReason: finish, chunkCount, error: null };
}

export function apiErrorText(e: unknown): string {
  if (e instanceof ApiError) return `HTTP ${e.status}: ${e.body}`;
  return e instanceof Error ? e.message : String(e);
}
