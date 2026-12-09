// Concurrency cap + global backoff + passive-detector broadcast shared by all
// protocol clients. Ported from Veridrop's ThrottledClient (AGPL-3.0).

import { ApiError, TransportError } from "./http";
import type { PassiveDetector } from "./detector";
import { addUsage, emptyUsage, type JsonObject, type UsageMetrics } from "./types";
import { sleep } from "./util";

export const MAX_BACKOFF_S = 30;

export interface CallResult {
  req: JsonObject;
  resp: JsonObject;
  headers: Headers;
  latencyMs: number;
}

class Semaphore {
  private waiters: Array<() => void> = [];
  constructor(private permits: number) {}

  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits--;
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.permits++;
    };
  }
}

export interface ThrottleOptions {
  maxConcurrent: number;
  maxRetries: number;
  retryableStatus: ReadonlySet<number>;
  passives: PassiveDetector[];
  signal: AbortSignal;
  /** Extract a usage delta from a non-stream response, or null. */
  usageOf: (resp: JsonObject) => UsageMetrics | null;
}

export class Throttle {
  private readonly sema: Semaphore;
  private backoffUntil = 0;
  requestCount = 0;
  backoffEvents = 0;
  readonly totalUsage: UsageMetrics = emptyUsage();
  readonly ttftSamplesMs: number[] = [];

  constructor(readonly opts: ThrottleOptions) {
    this.sema = new Semaphore(Math.max(1, opts.maxConcurrent));
  }

  get signal(): AbortSignal {
    return this.opts.signal;
  }

  private async waitForBackoff(): Promise<void> {
    for (;;) {
      const wait = this.backoffUntil - performance.now();
      if (wait <= 0) return;
      await sleep(wait, this.signal);
    }
  }

  private triggerBackoff(seconds: number): void {
    const until = performance.now() + seconds * 1000;
    if (until > this.backoffUntil) {
      this.backoffUntil = until;
      this.backoffEvents++;
    }
  }

  private retryAfterSeconds(e: ApiError, attempt: number): number {
    const ra = e.headers?.get("retry-after");
    if (ra) {
      const v = Number(ra);
      if (Number.isFinite(v)) return Math.min(v, MAX_BACKOFF_S);
    }
    return Math.min(2 ** attempt, MAX_BACKOFF_S);
  }

  broadcast(req: JsonObject, resp: JsonObject, headers: Headers, latencyMs: number): void {
    for (const d of this.opts.passives) {
      try {
        d.observe(req, resp, headers, latencyMs);
      } catch {
        // passive observation must not break the pipeline
      }
    }
  }

  absorb(usage: UsageMetrics | null): void {
    if (usage) addUsage(this.totalUsage, usage);
  }

  /**
   * Run one non-stream request with retry on retryable HTTP statuses and
   * transport errors. `retryTransport=false` skips retrying timeouts — used for
   * long-context probes where a retry would re-send hundreds of thousands of
   * tokens.
   */
  async call(op: () => Promise<CallResult>, broadcast: boolean, retryTransport = true): Promise<CallResult> {
    let last: unknown = null;
    for (let attempt = 0; attempt <= this.opts.maxRetries; attempt++) {
      await this.waitForBackoff();
      const release = await this.sema.acquire();
      let retry = false;
      try {
        this.requestCount++;
        const r = await op();
        this.absorb(this.opts.usageOf(r.resp));
        if (broadcast) this.broadcast(r.req, r.resp, r.headers, r.latencyMs);
        return r;
      } catch (e) {
        last = e;
        if (e instanceof ApiError && this.opts.retryableStatus.has(e.status) && attempt < this.opts.maxRetries) {
          this.triggerBackoff(this.retryAfterSeconds(e, attempt));
          retry = true;
        } else if (e instanceof TransportError && retryTransport && attempt < this.opts.maxRetries) {
          this.triggerBackoff(Math.min(2 ** attempt, MAX_BACKOFF_S));
          retry = true;
        } else {
          throw e;
        }
      } finally {
        release();
      }
      if (!retry) break;
    }
    throw last ?? new Error("retry loop exhausted");
  }

  /** Acquire a slot for a stream (no retry once events flow). */
  async acquireStreamSlot(): Promise<() => void> {
    await this.waitForBackoff();
    const release = await this.sema.acquire();
    this.requestCount++;
    return release;
  }
}
