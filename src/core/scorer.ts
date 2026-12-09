// Weighted score aggregation. Ported from Veridrop core/scorer.py (AGPL-3.0).

import type { DetectorResult, Json, Verdict } from "./types";
import { isObject } from "./util";

export function verdictFor(score: number): Verdict {
  if (score >= 70) return "passed";
  if (score >= 50) return "marginal";
  return "failed";
}

/**
 * True if any detector reported a critical-severity issue, via either
 * `details.critical_issue_count > 0` or `details.issues[*].severity == "critical"`.
 */
export function hasCriticalIssues(results: DetectorResult[]): boolean {
  for (const r of results) {
    if (r.status === "skip") continue;
    const d = isObject(r.details) ? r.details : {};
    const count = d.critical_issue_count;
    if (typeof count === "number" && count > 0) return true;
    for (const issue of Array.isArray(d.issues) ? d.issues : []) {
      if (isObject(issue) && issue.severity === "critical") return true;
    }
  }
  return false;
}

/** A detected impersonation caps "passed" at "marginal" regardless of score. */
export function effectiveVerdict(score: number, results: DetectorResult[]): Verdict {
  const base = verdictFor(score);
  if (base === "passed" && hasCriticalIssues(results)) return "marginal";
  return base;
}

export function summaryText(score: number, verdict: Verdict): string {
  if (verdict === "passed" && score >= 85) return "优秀";
  if (verdict === "passed") return "通过";
  if (verdict === "marginal") return "基本合格";
  return "未达标";
}

/** Weighted average over non-skipped results. */
export function computeTotal(results: DetectorResult[]): number {
  const valid = results.filter((r) => r.status !== "skip");
  if (!valid.length) return 0;
  const weightSum = valid.reduce((a, r) => a + r.weight, 0);
  if (weightSum <= 0) return 0;
  return valid.reduce((a, r) => a + r.score * r.weight, 0) / weightSum;
}

const FATAL_UPSTREAM_PATTERNS = [
  "credit balance is too low",
  "specified api usage limits",
  "usage limits",
  "insufficient_quota",
  "billing",
  "余额不足",
  "额度不足",
];

const FATAL_MODEL_UNAVAILABLE_PATTERNS = [
  "model_not_found",
  "model not found",
  "model_not_available",
  "model not available",
  "no available channel",
  "无可用渠道",
];

/** Run-level error when upstream quota / missing model blocks detection entirely. */
export function fatalRunError(results: DetectorResult[]): string | null {
  const haystacks: string[] = [];
  for (const r of results) {
    if (r.error) haystacks.push(r.error);
    collectNestedErrors(r.details, haystacks);
  }
  const text = haystacks.join("\n").toLowerCase();
  if (!text) return null;
  if (FATAL_UPSTREAM_PATTERNS.some((p) => text.includes(p))) {
    return "检测无效：上游返回余额不足或用量限制错误。请更换有额度的 API Key，或降低检测模式 / 换模型后重新检测。";
  }
  if (FATAL_MODEL_UNAVAILABLE_PATTERNS.some((p) => text.includes(p))) {
    return "检测无效：中转站没有当前模型的可用渠道，或不支持这个模型名。请换成该站已开通的模型后重新检测。";
  }
  return null;
}

function collectNestedErrors(value: Json, out: string[]): void {
  if (Array.isArray(value)) {
    for (const v of value) collectNestedErrors(v, out);
  } else if (isObject(value)) {
    if (typeof value.error === "string") out.push(value.error);
    for (const v of Object.values(value)) collectNestedErrors(v, out);
  }
}
