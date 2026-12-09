// OpenAI long-context truncation detector (needle-in-haystack).
// Ported from Veridrop protocols/openai/detectors/long_context.py (AGPL-3.0).
//
// Tiered, stop-on-first-failure: 32k catches transport caps, 100k mid-tier
// truncation, 200k (or the model's own window in extreme mode) catches
// "advertised X, actually routed to a smaller-window model".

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
import type { DetectorResult, JsonObject } from "../../core/types";
import { rethrowAbort, sleep } from "../../core/util";
import { apiErrorText, finishReason, messageText, usageOf, type ChatClient } from "./client";

const MAX_OUTPUT_TOKENS = 256;
const QUESTION_BUFFER = 1500;
/** OpenAI's TPM window is a 60s sliding window; wait it out once. */
const TPM_RETRY_WAIT_S = 75;

export const LONG_CONTEXT_OPT_IN_NOTE = "长上下文检测为可选项，需要勾选后才会运行（标准档约 $0.05–$0.50 / 极限档约 $0.05–$8）";

export class ChatLongContextDetector extends ActiveDetector<ChatClient> {
  readonly name = "long_context";
  readonly displayName = "长上下文真实性";
  readonly weight = 15;

  async run(client: ChatClient, model: string): Promise<DetectorResult> {
    const extreme = !!this.config?.includeLongContextExtreme;
    if (!this.config?.includeLongContext && !extreme) return this.skip(LONG_CONTEXT_OPT_IN_NOTE);

    const seed = `${client.baseUrl}:${model}:${Math.floor(Date.now() / 1000)}`;
    const ctxLimit = modelContextLimit(model);
    const tiers = extreme ? tiersForModel(ctxLimit) : [...STANDARD_TIERS];
    const results: TierResult[] = [];
    let cost = 0;
    let truncationAt: number | null = null;
    let reached: number | null = null;

    for (const target of tiers) {
      if (target > ctxLimit) {
        results.push({
          target_tokens: target,
          needles_total: 3,
          needles_found: 0,
          status: "skip",
          skip_reason: `模型 ${model} 上限为 ${ctxLimit} tokens，跳过此档`,
          estimated_cost_usd: 0,
          prompt_tokens_reported: null,
        });
        continue;
      }
      const r = await this.probeWithRetry(client, model, target, seed, ctxLimit);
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
      model_context_limit: ctxLimit,
      opt_in: true,
    });
  }

  private async probeWithRetry(client: ChatClient, model: string, target: number, seed: string, ctxLimit: number): Promise<TierResult> {
    const first = await this.probe(client, model, target, seed, ctxLimit);
    if (first.status !== "rate_limited") return first;
    await sleep(TPM_RETRY_WAIT_S * 1000, client.throttle.signal);
    const retry = await this.probe(client, model, target, seed, ctxLimit);
    retry.tpm_retry_attempted = true;
    retry.tpm_retry_wait_s = TPM_RETRY_WAIT_S;
    retry.estimated_cost_usd += first.estimated_cost_usd;
    return retry;
  }

  private async probe(client: ChatClient, model: string, target: number, seed: string, ctxLimit: number): Promise<TierResult> {
    const tierSeed = `${seed}:${target}`;
    const needles = makeNeedles(tierSeed);
    const haystack = assembleHaystack(Math.min(target - QUESTION_BUFFER, ctxLimit - QUESTION_BUFFER), needles, tierSeed, "openai");
    const prompt = haystack + buildQuestion(needles);
    let resp: JsonObject;
    try {
      ({ resp } = await client.chatCompletionsCreate(
        { model, max_completion_tokens: MAX_OUTPUT_TOKENS, temperature: 0, messages: [{ role: "user", content: prompt }] },
        { timeoutS: tierTimeoutS(target) },
      ));
    } catch (e) {
      rethrowAbort(e);
      const err = apiErrorText(e).slice(0, 1500);
      // 429 / TPM is the provider's own limit, not truncation evidence.
      const status = looksRateLimited(err) ? "rate_limited" : "fail";
      return {
        target_tokens: target,
        needles_total: needles.length,
        needles_found: 0,
        status,
        error: err,
        estimated_cost_usd: 0,
        prompt_tokens_reported: null,
        response_text_preview: null,
      };
    }
    if (finishReason(resp) === "content_filter") {
      return { target_tokens: target, needles_total: 3, needles_found: 0, status: "refused", estimated_cost_usd: estimateCostUsd(target, model), finish_reason: "content_filter" };
    }
    const text = messageText(resp);
    const recalls = evaluateRecalls(text, needles);
    const found = recalls.filter(Boolean).length;
    return {
      target_tokens: target,
      needles_total: needles.length,
      needles_found: found,
      needle_recalls: needles.map((n, i) => ({ label: n.label, found: recalls[i] })),
      status: found >= PASS_THRESHOLD ? "pass" : found >= PARTIAL_THRESHOLD ? "partial" : "fail",
      estimated_cost_usd: estimateCostUsd(target, model),
      prompt_tokens_reported: usageOf(resp).prompt_tokens ?? null,
      response_text_preview: text.slice(0, 400),
    };
  }
}
