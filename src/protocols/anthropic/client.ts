// Anthropic Messages API client with throttle. Ported from Veridrop
// protocols/anthropic/client.py (AGPL-3.0).

import { iterSse, postJson, postStreamLines } from "../../core/http";
import type { PassiveDetector } from "../../core/detector";
import { Throttle, type CallResult } from "../../core/throttle";
import { emptyUsage, type JsonObject, type UsageMetrics } from "../../core/types";
import { isInt, isObject } from "../../core/util";
import { lookupModel } from "./config";

export const ANTHROPIC_VERSION = "2023-06-01";
export const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529]);
export const MAX_RETRIES = 4;

/** max_tokens floor for models that always think, so thinking can't eat the whole answer. */
export const ALWAYS_THINKING_MIN_MAX_TOKENS = 4096;

/**
 * Adapt a probe body to what the target model accepts:
 * - strip sampling params on models that reject them (Opus 4.7+, all 5.x / Fable)
 * - turn forced tool_choice into "auto" where it is a 400 (Opus 5.5, Sonnet 5.5, Fable 5.1+)
 * - `quiet`: for probes that don't ask for thinking, keep thinking-by-default
 *   models from thinking (or, where it can't be turned off, give it room)
 */
export function sanitizeAnthropicBody(body: JsonObject, quiet = true): JsonObject {
  const info = typeof body.model === "string" ? lookupModel(body.model) : null;
  if (!info) return body;
  if (!info.acceptsTemperature) {
    delete body.temperature;
    delete body.top_p;
    delete body.top_k;
  }
  const tc = body.tool_choice;
  if (!info.forcedToolChoice && isObject(tc) && (tc.type === "any" || tc.type === "tool")) {
    body.tool_choice = { type: "auto" };
  }
  if (quiet && body.thinking === undefined) {
    if (info.quietThinking === "disabled" || info.quietThinking === "between_tools") {
      body.thinking = { type: info.quietThinking };
    } else if (info.quietThinking === "always") {
      const oc = isObject(body.output_config) ? body.output_config : {};
      body.output_config = { ...oc, effort: oc.effort ?? "low" };
      body.max_tokens = Math.max(isInt(body.max_tokens) ? body.max_tokens : 0, ALWAYS_THINKING_MIN_MAX_TOKENS);
    }
  }
  return body;
}

/** The client posts to /v1/messages itself, so a pasted `/v1` root is stripped. */
export function normalizeAnthropicBaseUrl(u: string): string {
  let s = u.trim().replace(/\/+$/, "");
  if (s.endsWith("/v1")) s = s.slice(0, -3).replace(/\/+$/, "");
  return s;
}

export interface StreamEvent {
  event: string;
  data: JsonObject;
}

export interface AnthropicClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutS: number;
  maxConcurrent: number;
  passives: PassiveDetector[];
  signal: AbortSignal;
}

function messagesUsage(resp: JsonObject): UsageMetrics | null {
  const usage = resp.usage;
  if (!isObject(usage)) return null;
  const u = emptyUsage();
  if (isInt(usage.input_tokens)) u.inputTokens = usage.input_tokens;
  if (isInt(usage.output_tokens)) u.outputTokens = usage.output_tokens;
  if (isInt(usage.cache_read_input_tokens)) u.cacheReadInputTokens = usage.cache_read_input_tokens;
  if (isInt(usage.cache_creation_input_tokens)) u.cacheCreationInputTokens = usage.cache_creation_input_tokens;
  return u;
}

export class AnthropicClient {
  readonly throttle: Throttle;
  readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(private readonly opts: AnthropicClientOptions) {
    this.baseUrl = normalizeAnthropicBaseUrl(opts.baseUrl);
    this.headers = {
      "x-api-key": opts.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
      // api.anthropic.com rejects requests carrying a browser Origin without this.
      "anthropic-dangerous-direct-browser-access": "true",
    };
    this.throttle = new Throttle({
      maxConcurrent: opts.maxConcurrent,
      maxRetries: MAX_RETRIES,
      retryableStatus: RETRYABLE_STATUS,
      passives: opts.passives,
      signal: opts.signal,
      usageOf: messagesUsage,
    });
  }

  async rawCreate(body: JsonObject, timeoutS?: number): Promise<CallResult> {
    const req = sanitizeAnthropicBody({ ...body });
    delete req.stream;
    const r = await postJson(`${this.baseUrl}/v1/messages`, this.headers, req, {
      timeoutS: timeoutS ?? this.opts.timeoutS,
      signal: this.opts.signal,
    });
    return { req, resp: r.json, headers: r.headers, latencyMs: r.latencyMs };
  }

  async messagesCreate(body: JsonObject, opts: { timeoutS?: number } = {}): Promise<CallResult> {
    return this.throttle.call(() => this.rawCreate(body, opts.timeoutS), true, opts.timeoutS === undefined);
  }

  /** POST /v1/messages/count_tokens. Relays often lack it; callers decide how much that matters. */
  async countTokens(body: JsonObject): Promise<CallResult> {
    const req = sanitizeAnthropicBody({ ...body }, false);
    delete req.stream;
    delete req.max_tokens;
    delete req.temperature;
    return this.throttle.call(async () => {
      const r = await postJson(`${this.baseUrl}/v1/messages/count_tokens`, this.headers, req, {
        timeoutS: Math.max(this.opts.timeoutS, 60),
        signal: this.opts.signal,
      });
      return { req, resp: r.json, headers: r.headers, latencyMs: r.latencyMs };
    }, false);
  }

  /**
   * Streaming POST /v1/messages, yields (event, elapsedMs). At stream end a
   * non-stream-equivalent response (message_start + message_delta) is
   * broadcast to passive detectors so they observe all traffic.
   */
  async *messagesStream(body: JsonObject): AsyncGenerator<[StreamEvent, number]> {
    const req = sanitizeAnthropicBody({ ...body, stream: true });
    const release = await this.throttle.acquireStreamSlot();
    const start = performance.now();
    const local = emptyUsage();
    let headers: Headers | null = null;
    let startMsg: JsonObject | null = null;
    let stopReason: unknown = null;
    let stopSequence: unknown = null;
    let deltaUsage: JsonObject | null = null;
    let ttftRecorded = false;
    try {
      const lines = postStreamLines(
        `${this.baseUrl}/v1/messages`,
        this.headers,
        req,
        { timeoutS: this.opts.timeoutS, signal: this.opts.signal },
        (h) => (headers = h),
      );
      for await (const raw of iterSse(lines)) {
        if (raw.event === null) continue;
        let data: JsonObject;
        try {
          const v = raw.data ? JSON.parse(raw.data) : {};
          data = isObject(v) ? v : { _raw: raw.data, _parse_error: true };
        } catch {
          data = { _raw: raw.data, _parse_error: true };
        }
        const ev: StreamEvent = { event: raw.event, data };
        const elapsed = Math.round(performance.now() - start);
        // First content_block_delta = first real model token.
        if (!ttftRecorded && ev.event === "content_block_delta") {
          this.throttle.ttftSamplesMs.push(elapsed);
          ttftRecorded = true;
        }
        if (ev.event === "message_start") {
          const msg = data.message;
          if (isObject(msg)) {
            startMsg ??= msg;
            const u = isObject(msg.usage) ? msg.usage : {};
            if (isInt(u.input_tokens)) local.inputTokens = u.input_tokens;
            if (isInt(u.cache_read_input_tokens)) local.cacheReadInputTokens = u.cache_read_input_tokens;
            if (isInt(u.cache_creation_input_tokens)) local.cacheCreationInputTokens = u.cache_creation_input_tokens;
          }
        } else if (ev.event === "message_delta") {
          const d = isObject(data.delta) ? data.delta : {};
          if ("stop_reason" in d) stopReason = d.stop_reason;
          if ("stop_sequence" in d) stopSequence = d.stop_sequence;
          if (isObject(data.usage)) {
            deltaUsage = data.usage;
            // output_tokens in message_delta is cumulative, not a delta.
            if (isInt(data.usage.output_tokens)) local.outputTokens = data.usage.output_tokens;
          }
        }
        yield [ev, elapsed];
      }
    } finally {
      release();
      this.throttle.absorb(local);
      if (startMsg) {
        const final: JsonObject = { ...(startMsg as JsonObject), stop_reason: stopReason, stop_sequence: stopSequence };
        if (deltaUsage) final.usage = { ...(isObject((startMsg as JsonObject).usage) ? (startMsg as JsonObject).usage : {}), ...(deltaUsage as JsonObject) };
        this.throttle.broadcast(req, final, headers ?? new Headers(), Math.round(performance.now() - start));
      }
    }
  }
}

export function joinText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => isObject(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => (b as JsonObject).text as string)
    .join("");
}
