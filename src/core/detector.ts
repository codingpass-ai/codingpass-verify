// Detector base classes. Ported from Veridrop core/detectors_base.py (AGPL-3.0).
//
//   BaseDetector      metadata + appliesTo filter
//   ├── ActiveDetector   runs its own request(s)
//   └── PassiveDetector  observes other detectors' (request, response) for free

import type { DetectorResult, DetectorStatus, ExecutionConfig, JsonObject } from "./types";
import { errorMessage } from "./util";

export abstract class BaseDetector {
  abstract readonly name: string;
  abstract readonly displayName: string;
  abstract readonly weight: number;
  /** Injected by the runner before run()/observe(). */
  config: ExecutionConfig | null = null;

  appliesTo(_model: string): boolean {
    return true;
  }

  protected result(
    status: DetectorStatus,
    score: number,
    details: JsonObject = {},
    error: string | null = null,
    durationMs: number | null = null,
  ): DetectorResult {
    return {
      name: this.name,
      displayName: this.displayName,
      status,
      score: Math.max(0, Math.min(100, score)),
      weight: this.weight,
      details,
      durationMs,
      error,
    };
  }

  skip(reason: string): DetectorResult {
    return this.result("skip", 0, { skip_reason: reason });
  }

  errorResult(error: string, details: JsonObject = {}): DetectorResult {
    return this.result("error", 0, details, error);
  }
}

export abstract class ActiveDetector<C = unknown> extends BaseDetector {
  readonly kind = "active" as const;

  abstract run(client: C, model: string): Promise<DetectorResult>;

  async timedRun(client: C, model: string): Promise<DetectorResult> {
    const start = performance.now();
    try {
      const r = await this.run(client, model);
      if (r.durationMs === null) r.durationMs = Math.round(performance.now() - start);
      return r;
    } catch (e) {
      // A detector must never crash the runner.
      return {
        ...this.errorResult(errorMessage(e), { exception_type: e instanceof Error ? e.name : typeof e }),
        durationMs: Math.round(performance.now() - start),
      };
    }
  }
}

export abstract class PassiveDetector extends BaseDetector {
  readonly kind = "passive" as const;

  observe(_request: JsonObject, _response: JsonObject, _headers: Headers, _latencyMs: number): void {
    // Override to accumulate state across requests.
  }

  abstract finalize(): DetectorResult;
}

export type AnyDetector<C = unknown> = ActiveDetector<C> | PassiveDetector;
