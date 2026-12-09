// Detector orchestrator. Ported from Veridrop core/runner.py (AGPL-3.0).
//
// - Filter detectors by mode + appliesTo(model).
// - Split into active vs passive; actives run concurrently through a throttled
//   client that broadcasts every response to the passives.
// - Overall timeout / user cancellation abort in-flight requests; detectors
//   that had already finished keep their results.

import type { ActiveDetector, AnyDetector, PassiveDetector } from "./detector";
import type { Throttle } from "./throttle";
import type { DetectorResult, ExecutionConfig, Mode, PerformanceMetrics } from "./types";

export type ProgressEvent =
  | { type: "plan"; names: Array<{ name: string; displayName: string; kind: "active" | "passive" }> }
  | { type: "start"; name: string }
  | { type: "done"; result: DetectorResult }
  | { type: "requests"; count: number };

export interface RunOutcome {
  results: DetectorResult[];
  performance: PerformanceMetrics;
  timedOut: boolean;
  cancelled: boolean;
}

export interface ProtocolRunnerSpec<C> {
  detectors: AnyDetector<C>[];
  modeDetectors: Record<Mode, ReadonlySet<string>>;
  /** Build the throttled client; it must route requests through `signal`. */
  makeClient: (passives: PassiveDetector[], signal: AbortSignal) => { client: C; throttle: Throttle };
  /** Minimal streaming request so TTFT is measured even in quick mode. */
  ttftProbe?: (client: C, model: string) => Promise<void>;
}

export class RunCancelled extends Error {
  constructor() {
    super("检测已取消");
    this.name = "AbortError";
  }
}

export class OverallTimeout extends Error {
  constructor(seconds: number) {
    super(`整体超时 (${seconds}s)`);
    this.name = "AbortError";
  }
}

export async function runDetectors<C>(
  spec: ProtocolRunnerSpec<C>,
  config: ExecutionConfig,
  model: string,
  userSignal: AbortSignal | undefined,
  onProgress: (e: ProgressEvent) => void = () => {},
): Promise<RunOutcome> {
  const modeSet = spec.modeDetectors[config.mode];
  const selected = spec.detectors.filter((d) => modeSet.has(d.name) && d.appliesTo(model));
  const selectedNames = new Set(selected.map((d) => d.name));
  const active = selected.filter((d): d is ActiveDetector<C> => d.kind === "active");
  const passive = selected.filter((d): d is PassiveDetector => d.kind === "passive");

  const skipped = spec.detectors
    .filter((d) => !selectedNames.has(d.name))
    .map((d) => d.skip(modeSet.has(d.name) ? "model-excluded" : "mode-excluded"));

  for (const d of selected) d.config = config;

  const ctrl = new AbortController();
  const onUserAbort = () => ctrl.abort(new RunCancelled());
  if (userSignal?.aborted) ctrl.abort(new RunCancelled());
  userSignal?.addEventListener("abort", onUserAbort, { once: true });
  const overallTimer = setTimeout(() => ctrl.abort(new OverallTimeout(config.overallTimeoutS)), config.overallTimeoutS * 1000);

  const { client, throttle } = spec.makeClient(passive, ctrl.signal);
  const reqTicker = setInterval(() => onProgress({ type: "requests", count: throttle.requestCount }), 500);

  onProgress({
    type: "plan",
    names: selected.map((d) => ({ name: d.name, displayName: d.displayName, kind: d.kind })),
  });

  const started = performance.now();
  let abortedAt: number | null = null;
  ctrl.signal.addEventListener("abort", () => (abortedAt = performance.now()), { once: true });

  let activeResults: DetectorResult[];
  try {
    activeResults = await Promise.all(
      active.map(async (d) => {
        onProgress({ type: "start", name: d.name });
        let r = await d.timedRun(client, model);
        const finishedLate = abortedAt !== null;
        if (finishedLate) {
          // Results produced after the abort are artefacts of the abort itself.
          const reason = ctrl.signal.reason;
          const msg = reason instanceof Error ? reason.message : "aborted";
          r = { ...d.errorResult(msg, { timeout_s: config.overallTimeoutS }), durationMs: r.durationMs };
        }
        onProgress({ type: "done", result: r });
        return r;
      }),
    );
  } finally {
    clearTimeout(overallTimer);
  }
  const totalLatencyMs = Math.round(performance.now() - started);

  const cancelled = ctrl.signal.aborted && ctrl.signal.reason instanceof RunCancelled;
  const timedOut = ctrl.signal.aborted && ctrl.signal.reason instanceof OverallTimeout;

  if (!ctrl.signal.aborted && spec.ttftProbe && throttle.ttftSamplesMs.length === 0) {
    try {
      await spec.ttftProbe(client, model);
    } catch {
      // probe failures must not crash the run
    }
  }

  const passiveResults = passive.map((d) => {
    let r: DetectorResult;
    try {
      r = d.finalize();
    } catch (e) {
      r = d.errorResult(e instanceof Error ? e.message : String(e));
    }
    onProgress({ type: "done", result: r });
    return r;
  });

  clearInterval(reqTicker);
  userSignal?.removeEventListener("abort", onUserAbort);
  onProgress({ type: "requests", count: throttle.requestCount });

  const ttft = throttle.ttftSamplesMs.length ? Math.min(...throttle.ttftSamplesMs) : null;
  return {
    results: [...activeResults, ...passiveResults, ...skipped],
    performance: {
      totalLatencyMs,
      ttftMs: ttft,
      usage: throttle.totalUsage,
      requestCount: throttle.requestCount,
      backoffEvents: throttle.backoffEvents,
    },
    timedOut,
    cancelled,
  };
}
