// Core data types. Ported from Veridrop (relay_detector/core/models.py, AGPL-3.0).

export type Mode = "quick" | "standard" | "full";
export type Protocol = "anthropic" | "openai" | "gemini" | "domestic";
export type DetectionTier = "cryptographic" | "behavioral" | "protocol";
export type DetectorStatus = "pass" | "fail" | "skip" | "error";
export type Verdict = "passed" | "marginal" | "failed";

// Relay responses are arbitrary JSON; detectors inspect them defensively.
export type Json = any;
export type JsonObject = Record<string, Json>;

export interface ExecutionConfig {
  mode: Mode;
  maxConcurrent: number;
  requestTimeoutS: number;
  overallTimeoutS: number;
  /** Opt-in needle-in-haystack probe, 32k / 100k / 200k tiers. */
  includeLongContext: boolean;
  /** Opt-in adaptive tiers up to the model's advertised window. Superset of the above. */
  includeLongContextExtreme: boolean;
}

// Upstream uses 60 / 120 / 180 s. Raised by 30 s each: Opus adaptive thinking
// at effort=xhigh alone can take close to a minute through a slow relay.
const MODE_TIMEOUTS: Record<Mode, number> = { quick: 90, standard: 150, full: 210 };

export function configForMode(mode: Mode, overrides: Partial<ExecutionConfig> = {}): ExecutionConfig {
  return {
    mode,
    maxConcurrent: 3,
    requestTimeoutS: 30,
    overallTimeoutS: MODE_TIMEOUTS[mode],
    includeLongContext: false,
    includeLongContextExtreme: false,
    ...overrides,
  };
}

export interface DetectorResult {
  name: string;
  displayName: string;
  status: DetectorStatus;
  score: number;
  weight: number;
  details: JsonObject;
  durationMs: number | null;
  error: string | null;
}

export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}

export function emptyUsage(): UsageMetrics {
  return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: null, cacheCreationInputTokens: null };
}

export function addUsage(into: UsageMetrics, other: UsageMetrics): void {
  into.inputTokens += other.inputTokens;
  into.outputTokens += other.outputTokens;
  if (other.cacheReadInputTokens !== null) {
    into.cacheReadInputTokens = (into.cacheReadInputTokens ?? 0) + other.cacheReadInputTokens;
  }
  if (other.cacheCreationInputTokens !== null) {
    into.cacheCreationInputTokens = (into.cacheCreationInputTokens ?? 0) + other.cacheCreationInputTokens;
  }
}

export interface PerformanceMetrics {
  totalLatencyMs: number;
  ttftMs: number | null;
  usage: UsageMetrics;
  requestCount: number;
  backoffEvents: number;
}

export interface DetectionReport {
  id: string;
  protocol: Protocol;
  tier: DetectionTier;
  tierTitle: string;
  tierMessage: string;
  baseUrl: string;
  apiKeyMasked: string;
  targetModel: string;
  mode: Mode;
  timestamp: string;
  totalScore: number;
  verdict: Verdict;
  results: DetectorResult[];
  performance: PerformanceMetrics;
  summary: string;
  runError: string | null;
  cancelled: boolean;
  selfReportedIdentity: string | null;
  detectedNonAnthropicBrands: string[];
  /** Domestic: vendor label (DeepSeek …) and the official model the relay name maps to. */
  vendorLabel?: string;
  officialModel?: string;
}

export function maskApiKey(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return key.slice(0, 2) + "•".repeat(key.length - 2);
  return `${key.slice(0, 6)}${"•".repeat(6)}${key.slice(-2)}`;
}
