// Claude long-context truncation detector. Ported from Veridrop
// protocols/anthropic/detectors/long_context.py (AGPL-3.0).
//
// Same tiers as the OpenAI variant, but haystack size is verified with
// /v1/messages/count_tokens before the expensive request: the chars/token
// estimate is only a first guess, and near-limit tiers on 1M models must be
// sized precisely or the model's own 400 would be blamed on the relay.

import { ActiveDetector } from "../../core/detector";
import {
  aggregateTiers,
  assembleHaystack,
  buildQuestion,
  estimateCostUsd,
  evaluateRecalls,
  looksRateLimited,
  makeNeedles,
  modelContextLimit,
  PARTIAL_THRESHOLD,
  PASS_THRESHOLD,
  STANDARD_TIERS,
  tierTimeoutS,
  tiersForModel,
  type TierResult,
} from "../../core/longContext";
import { ApiError } from "../../core/http";
import type { DetectorResult, JsonObject } from "../../core/types";
import { intOrNull, isObject, rethrowAbort, sleep } from "../../core/util";
import { LONG_CONTEXT_OPT_IN_NOTE } from "../chat/longContext";
import { joinText, type AnthropicClient } from "./client";
import { DETECTOR_WEIGHTS } from "./config";

const MAX_OUTPUT_TOKENS = 256;
const QUESTION_BUFFER = 1500;
const TOKEN_COUNT_MARGIN = 500;
const MAX_TOKEN_COUNT_ATTEMPTS = 2;
const NEAR_LIMIT_PRECOUNT_THRESHOLD = 0.8;
const NEAR_LIMIT_INITIAL_TARGET_RATIO = 0.62;
const TOKEN_TARGET_TOLERANCE_FRAC = 0.02;
const TPM_RETRY_WAIT_S = 75;
const PROMPT_TOO_LONG_RE = /prompt is too long:\s*([\d,]+)\s*tokens?\s*>\s*([\d,]+)\s*maximum/i;

const requiresPreciseCount = (target: number, ctx: number) => ctx >= 1_000_000 && target >= Math.floor(ctx * NEAR_LIMIT_PRECOUNT_THRESHOLD);

function initialHaystackTarget(target: number, ctx: number): number {
  let t = Math.min(target - QUESTION_BUFFER, ctx - QUESTION_BUFFER);
  // Opus 1M synthetic haystacks can tokenize denser than the estimate; start
  // below the nominal tier and let count_tokens tighten it.
  if (requiresPreciseCount(target, ctx)) t = Math.floor(t * NEAR_LIMIT_INITIAL_TARGET_RATIO);
  return Math.max(1000, t);
}

function withinTarget(counted: number, desired: number, budget: number): boolean {
  const lower = Math.floor(desired * (1 - TOKEN_TARGET_TOLERANCE_FRAC));
  const upper = Math.min(budget, Math.floor(desired * (1 + TOKEN_TARGET_TOLERANCE_FRAC)));
  return counted >= lower && counted <= upper;
}

function looksDetectorOverflow(err: string, ctx: number): boolean {
  const m = PROMPT_TOO_LONG_RE.exec(err);
  if (!m) return false;
  const requested = Number(m[1].replace(/,/g, ""));
  const maximum = Number(m[2].replace(/,/g, ""));
  return requested > maximum && maximum === ctx;
}

function skipTier(target: number, reason: string, extra: JsonObject = {}): TierResult {
  return {
    target_tokens: target,
    needles_total: 3,
    needles_found: 0,
    status: "skip",
    skip_reason: reason,
    estimated_cost_usd: 0,
    input_tokens_reported: null,
    response_text_preview: null,
    ...extra,
  };
}

export class ClaudeLongContextDetector extends ActiveDetector<AnthropicClient> {
  readonly name = "long_context";
  readonly displayName = "长上下文真实性";
  readonly weight = DETECTOR_WEIGHTS.long_context;

  async run(client: AnthropicClient, model: string): Promise<DetectorResult> {
    const extreme = !!this.config?.includeLongContextExtreme;
    if (!this.config?.includeLongContext && !extreme) return this.skip(LONG_CONTEXT_OPT_IN_NOTE);

    const seed = `${client.baseUrl}:${model}:${Math.floor(Date.now() / 1000)}`;
    const ctx = modelContextLimit(model);
    const tiers = extreme ? tiersForModel(ctx) : [...STANDARD_TIERS];
    const results: TierResult[] = [];
    let cost = 0;
    let truncationAt: number | null = null;
    let reached: number | null = null;

    for (const target of tiers) {
      if (target > ctx) {
        results.push(skipTier(target, `模型 ${model} 上限为 ${ctx} tokens，跳过此档`));
        continue;
      }
      let r = await this.probe(client, model, target, seed, ctx);
      if (r.status === "rate_limited") {
        await sleep(TPM_RETRY_WAIT_S * 1000, client.throttle.signal);
        const retry = await this.probe(client, model, target, seed, ctx);
        retry.tpm_retry_attempted = true;
        retry.tpm_retry_wait_s = TPM_RETRY_WAIT_S;
        retry.estimated_cost_usd += r.estimated_cost_usd;
        r = retry;
      }
      results.push(r);
      cost += r.estimated_cost_usd;
      reached = target;
      if (r.status === "rate_limited" || r.status === "refused" || r.status === "partial") break;
      if (r.status === "fail") {
        const lastPass = [...results.slice(0, -1)].reverse().find((t) => t.status === "pass");
        truncationAt = lastPass ? Math.floor((lastPass.target_tokens + target) / 2) : Math.floor(target / 2);
        break;
      }
    }

    const { score, status, summary } = aggregateTiers(results);
    return this.result(status, score, {
      summary,
      tier_strategy: extreme ? "extreme" : "standard",
      tiers_tested: results,
      highest_tier_reached: reached,
      truncation_inferred_at_tokens: truncationAt,
      estimated_cost_usd: Math.round(cost * 10_000) / 10_000,
      model,
      model_context_limit: ctx,
      opt_in: true,
    });
  }

  private async precount(client: AnthropicClient, model: string, prompt: string): Promise<number | null> {
    try {
      const { resp } = await client.countTokens({ model, messages: [{ role: "user", content: prompt }] });
      return intOrNull(resp.input_tokens);
    } catch (e) {
      rethrowAbort(e);
      return null;
    }
  }

  private async probe(client: AnthropicClient, model: string, target: number, seed: string, ctx: number): Promise<TierResult> {
    const tierSeed = `${seed}:${target}`;
    const needles = makeNeedles(tierSeed);
    const question = buildQuestion(needles);
    let haystackTarget = initialHaystackTarget(target, ctx);
    let prompt = assembleHaystack(haystackTarget, needles, tierSeed, "anthropic") + question;

    const budget = ctx - TOKEN_COUNT_MARGIN;
    const desired = Math.min(target, budget);
    const countRequired = requiresPreciseCount(target, ctx);
    let attempts = 0;
    let resizes = 0;
    let precounted: number | null = null;
    const meta = () => ({ input_tokens_precounted: precounted, count_tokens_attempts: attempts, sizing_iterations: resizes });

    for (let attempt = 0; attempt < MAX_TOKEN_COUNT_ATTEMPTS; attempt++) {
      attempts++;
      precounted = await this.precount(client, model, prompt);
      if (precounted === null) {
        if (countRequired || resizes) {
          return skipTier(target, "count_tokens unavailable for required Anthropic long-context sizing; skipped to avoid a false truncation verdict", meta());
        }
        break;
      }
      if (countRequired ? withinTarget(precounted, desired, budget) : precounted <= budget) break;
      if (attempt === MAX_TOKEN_COUNT_ATTEMPTS - 1) {
        return skipTier(target, "detector prompt could not be sized to the requested token tier after count-driven adjustment", {
          ...meta(),
          error: `count_tokens=${precounted}, desired=${desired}, budget=${budget}`,
        });
      }
      const ratio = desired / Math.max(precounted, 1);
      haystackTarget = Math.max(1000, Math.floor(haystackTarget * ratio * (ratio < 1 ? 0.99 : 1)));
      resizes++;
      prompt = assembleHaystack(haystackTarget, needles, tierSeed, "anthropic") + question;
    }

    let resp: JsonObject;
    try {
      ({ resp } = await client.messagesCreate(
        { model, max_tokens: MAX_OUTPUT_TOKENS, temperature: 0, messages: [{ role: "user", content: prompt }] },
        { timeoutS: tierTimeoutS(target) },
      ));
    } catch (e) {
      rethrowAbort(e);
      const err = (e instanceof ApiError ? `HTTP ${e.status}: ${e.body}` : e instanceof Error ? e.message : String(e)).slice(0, 1500);
      if (looksRateLimited(err, ["overloaded_error"])) {
        return { target_tokens: target, needles_total: 3, needles_found: 0, status: "rate_limited", error: err, estimated_cost_usd: 0, ...meta() };
      }
      if (looksDetectorOverflow(err, ctx)) {
        return skipTier(target, "provider reported the constructed prompt exceeds the known model context limit; treating as detector prompt overflow, not relay truncation", { ...meta(), error: err });
      }
      return { target_tokens: target, needles_total: 3, needles_found: 0, status: "fail", error: err, estimated_cost_usd: 0, ...meta() };
    }
    if (resp.stop_reason === "refusal") {
      return { target_tokens: target, needles_total: 3, needles_found: 0, status: "refused", estimated_cost_usd: estimateCostUsd(target, model), stop_reason: "refusal", ...meta() };
    }
    const text = joinText(resp.content);
    const recalls = evaluateRecalls(text, needles);
    const found = recalls.filter(Boolean).length;
    return {
      target_tokens: target,
      needles_total: needles.length,
      needles_found: found,
      needle_recalls: needles.map((n, i) => ({ label: n.label, found: recalls[i] })),
      status: found >= PASS_THRESHOLD ? "pass" : found >= PARTIAL_THRESHOLD ? "partial" : "fail",
      estimated_cost_usd: estimateCostUsd(target, model),
      input_tokens_reported: isObject(resp.usage) ? (resp.usage.input_tokens ?? null) : null,
      response_text_preview: text.slice(0, 400),
      ...meta(),
    };
  }
}
