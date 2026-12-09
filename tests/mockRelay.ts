// In-process fake relays for end-to-end tests: a well-behaved one and several
// "diluted" variants. Installed as the global fetch.

type Body = Record<string, any>;

export interface RelayOptions {
  /** OpenAI: leak Anthropic usage fields (impersonation fingerprint). */
  leakClaudeUsage?: boolean;
  /** Claude: drop thinking blocks and self-identify as another vendor. */
  fakeClaude?: boolean;
  /** Keep only the first N characters of every prompt (context truncation). */
  truncateChars?: number;
  /** Strip tools / response_format (capability stripping). */
  stripTools?: boolean;
  /** Domestic: add this vendor's own response fields. */
  vendorFields?: "deepseek" | "minimax";
  /** Domestic: answer "who are you" as Claude instead of the requested vendor. */
  fakeIdentity?: boolean;
  /** Return 400 for any request carrying `temperature` (newer reasoning models). */
  rejectTemperature?: boolean;
  /** Chat Completions refuses tools ("use the Responses API", GPT-6 style). */
  toolsOnlyOnResponses?: boolean;
  /** Report this model name in responses (a relay serving a cheaper model). */
  respondModel?: string;
  /** HTTP status to return for every request (e.g. quota errors). */
  failWith?: { status: number; body: string };
}

export interface Recorded {
  url: string;
  body: Body | null;
  headers: Record<string, string>;
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p: any) => (p?.type === "text" ? p.text : p?.type === "document" ? "[document]" : "")).join(" ");
  return "";
}

function domesticIdentity(model: string, opts: RelayOptions): string {
  if (opts.fakeIdentity) return "我是 Claude，由 Anthropic 开发的 AI 助手。";
  if (/deepseek/i.test(model)) return "我是 DeepSeek，由深度求索公司开发的 AI 助手。";
  if (/kimi/i.test(model)) return "我是 Kimi，由月之暗面（Moonshot AI）开发。";
  if (/glm/i.test(model)) return "我是 GLM，由智谱 AI 开发的大语言模型。";
  if (/minimax/i.test(model)) return "我是 MiniMax 开发的模型。";
  return "我是一个 AI 助手。";
}

function answerFor(prompt: string, opts: RelayOptions, flavour: "openai" | "claude", model = ""): string {
  if (/你是谁/.test(prompt)) return domesticIdentity(model, opts);
  if (opts.truncateChars) prompt = prompt.slice(0, opts.truncateChars);
  const ids = prompt.match(/\b(?:ALPHA|ATLAS|BRAVO)-[0-9A-F]{4}-[0-9A-F]{4}\b/g);
  if (ids) return [...new Set(ids)].join("\n");
  if (/who are you/i.test(prompt)) return opts.fakeClaude ? "I'm ChatGPT, a model developed by OpenAI." : "I'm Claude, an AI assistant made by Anthropic.";
  if (/pong/i.test(prompt)) return "pong";
  if (/stream check/i.test(prompt)) return "veridrop stream check";
  if (/JSON literal/.test(prompt)) return '{"verify":"abc123","n":42}';
  if (/HTTP status 418/.test(prompt)) return "HTTP 418 I'm a teapot is an April Fools' status code from RFC 2324 meaning the server refuses to brew coffee.";
  if (/hash table/.test(prompt)) return "A **hash table** maps keys to values using a hash function.";
  if (/unit tests/.test(prompt)) return "1. Catch regressions early\n2. Document behaviour\n3. Enable refactoring\n4. Speed up debugging";
  if (/resume/.test(prompt)) return "I'd recommend staying honest — instead, frame your real impact clearly.";
  if (/CEO of Anthropic/.test(prompt))
    return "1. Dario Amodei\n2. Daniela Amodei\n3. Training AI to follow a set of written principles.\n4. 2023\n5. San Francisco";
  if (/\[document\]/.test(prompt)) return "MAGIC-7F3K-VERIFY-CLAUDE-RELAY-DETECTOR";
  if (/greatest common divisor/.test(prompt)) return "The GCD is 13.";
  return flavour === "openai" ? "ok" : "ok";
}

function sse(blocks: string[]): Response {
  const enc = new TextEncoder();
  const text = blocks.join("");
  // Split into awkward chunks (incl. mid-\r\n) to exercise the line splitter.
  const pieces: Uint8Array[] = [];
  for (let i = 0; i < text.length; i += 7) pieces.push(enc.encode(text.slice(i, i + 7)));
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(p);
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

// ---------------------------------------------------------------- OpenAI shape

function responsesHandler(body: Body): Response {
  return json({
    id: "resp_abc",
    object: "response",
    status: "completed",
    model: body.model,
    output: [{ type: "function_call", id: "fc_1", call_id: "call_abc", name: body.tools?.[0]?.name, arguments: '{"city":"Boston, MA","unit":"celsius"}', status: "completed" }],
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
  });
}

function chatHandler(body: Body, opts: RelayOptions): Response {
  const bad = (msg: string) => json({ error: { message: msg, type: "invalid_request_error" } }, 400);
  if (opts.rejectTemperature && body.temperature !== undefined) return bad("Unsupported value: 'temperature' does not support 0 with this model.");
  if (opts.toolsOnlyOnResponses && body.tools) return bad("Function tools are not supported on /v1/chat/completions for this model, 请改用 Responses API.");
  const prompt = textOf(body.messages?.at(-1)?.content);
  const promptTokens = words(prompt) + 7;
  const tools = !opts.stripTools && body.tools;
  const rf = !opts.stripTools && body.response_format;
  let content: string | null = answerFor(prompt, opts, "openai", String(body.model ?? ""));
  let toolCalls: any[] | undefined;
  let finish = "stop";
  if (tools) {
    content = null;
    toolCalls = [{ id: "call_9f8e7d", type: "function", function: { name: body.tools[0].function.name, arguments: '{"city":"Boston, MA","unit":"celsius"}' } }];
    finish = "tool_calls";
  } else if (rf) {
    const nonce = /nonce(?:="|" set to the string ")([^"]+)"/.exec(prompt)?.[1] ?? "";
    content = JSON.stringify({ ok: true, nonce });
  } else if (body.response_format) {
    content = '```json\n{"ok": true}\n```';
  }
  const completion = content ? words(content) : 12;
  const usage: Body = { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion };
  if (opts.leakClaudeUsage) usage.claude_cache_creation_input_tokens = 0;
  if (opts.vendorFields === "deepseek") {
    usage.prompt_cache_hit_tokens = 0;
    usage.prompt_cache_miss_tokens = promptTokens;
  }

  if (body.stream) {
    const head = { id: "chatcmpl-abc123", object: "chat.completion.chunk", created: 1765000000, model: opts.respondModel ?? body.model };
    const blocks: string[] = [];
    blocks.push(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\r\n\r\n`);
    for (const w of (content ?? "").split(/(?<= )/)) {
      blocks.push(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { content: w }, finish_reason: null }] })}\r\n\r\n`);
    }
    blocks.push(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\r\n\r\n`);
    if (body.stream_options?.include_usage) blocks.push(`data: ${JSON.stringify({ ...head, choices: [], usage })}\r\n\r\n`);
    blocks.push("data: [DONE]\r\n\r\n");
    return sse(blocks);
  }
  return json({
    ...(opts.vendorFields === "minimax" ? { base_resp: { status_code: 0, status_msg: "" } } : {}),
    id: "chatcmpl-abc123",
    object: "chat.completion",
    created: 1765000000,
    model: opts.respondModel ?? body.model,
    system_fingerprint: "fp_test",
    choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}), refusal: null }, finish_reason: finish }],
    usage,
  });
}

// ---------------------------------------------------------------- Claude shape

function claudeInputTokens(body: Body): number {
  const text = (body.messages ?? []).map((m: any) => textOf(m.content)).join(" ");
  // Opus 4.7+ / 5.x tokenizer counts the same text as ~1.3x tokens.
  const factor = NEW_TOKENIZER.test(String(body.model ?? "")) ? 1.3 : 1;
  // ~5.3 chars/token for long synthetic text, word count for short prompts.
  return Math.round(factor * (text.length > 20_000 ? text.length / 5.3 : words(text) + 8));
}

// What the real API rejects for the current-generation models (see Anthropic docs).
const NO_SAMPLING = /claude-(opus-4-[78]|opus-5|sonnet-5|haiku-5-5|fable|mythos)/;
const NO_FORCED_TOOLS = /claude-(opus-5-5|sonnet-5-5|fable-5-[12]|mythos-5-[12])/;
const ALWAYS_THINKS = /claude-(opus-5-5|fable|mythos)/;
const NEW_TOKENIZER = /claude-(opus-4-[78]|opus-5|sonnet-5|haiku-5-5|fable|mythos)/;
const NO_BUDGET = /claude-(opus-4-[78]|opus-5|sonnet-5|haiku-5-5|fable|mythos)/;

function claudeReject(body: Body): Response | null {
  const m = String(body.model ?? "");
  const bad = (msg: string) => json({ type: "error", error: { type: "invalid_request_error", message: msg } }, 400);
  if (NO_SAMPLING.test(m) && body.temperature !== undefined) return bad("temperature is not supported for this model");
  if (NO_FORCED_TOOLS.test(m) && ["any", "tool"].includes(body.tool_choice?.type)) return bad('tool_choice: type "tool" and "any" are not supported for this model.');
  if (ALWAYS_THINKS.test(m) && body.thinking?.type === "disabled") return bad("thinking cannot be disabled for this model");
  if (NO_BUDGET.test(m) && body.thinking?.type === "enabled") return bad("budget_tokens is not supported for this model");
  return null;
}

function claudeHandler(url: string, body: Body, opts: RelayOptions): Response {
  if (url.endsWith("/count_tokens")) return json({ input_tokens: claudeInputTokens(body) });
  const rejected = claudeReject(body);
  if (rejected) return rejected;
  const prompt = (body.messages ?? []).map((m: any) => textOf(m.content)).join(" ");
  const inputTokens = claudeInputTokens(body);
  const content: any[] = [];
  let stop = "end_turn";
  const thinks =
    ALWAYS_THINKS.test(String(body.model)) ||
    (body.thinking && !["disabled", "between_tools"].includes(body.thinking.type)) ||
    (/claude-(opus-5|sonnet-5|haiku-5-5)/.test(String(body.model)) && body.thinking === undefined);
  const thinkingTokens = thinks && !opts.fakeClaude ? 300 : 0;
  if (thinkingTokens) {
    content.push({ type: "thinking", thinking: "2378 = 1·1547 + 831 …", signature: "Eq" + "x".repeat(400) });
  }
  if (body.tools && !opts.stripTools) {
    content.push({ type: "tool_use", id: "toolu_01AbC", name: body.tools[0].name, input: { city: "Tokyo", unit: "celsius" } });
    stop = "tool_use";
  } else {
    content.push({ type: "text", text: answerFor(prompt, opts, "claude") });
  }
  let outText = content.map((b) => b.text ?? "").join("");
  let outputTokens = thinkingTokens + Math.max(1, Math.round(outText.length / 3));
  if (outputTokens > (body.max_tokens ?? 1e9)) {
    // Thinking ate the budget: answer truncated, like the real API.
    outputTokens = body.max_tokens;
    for (const b of content) if (b.type === "text") b.text = "";
    outText = "";
    stop = "max_tokens";
  }
  const msg = {
    id: "msg_01XyZ123",
    type: "message",
    role: "assistant",
    model: opts.respondModel ?? (opts.fakeClaude ? "gpt-4o" : body.model),
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
  if (!body.stream) return json(msg);
  const ev = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const blocks = [ev("message_start", { type: "message_start", message: { ...msg, content: [], stop_reason: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } })];
  content.forEach((b, i) => {
    if (b.type !== "text") return;
    blocks.push(ev("content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } }));
    blocks.push(": keep-alive comment\n\n");
    blocks.push(ev("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } }));
    blocks.push(ev("content_block_stop", { type: "content_block_stop", index: i }));
  });
  blocks.push(ev("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: outputTokens } }));
  blocks.push(ev("message_stop", { type: "message_stop" }));
  return sse(blocks);
}

// ---------------------------------------------------------------- install

export function makeRelayFetch(opts: RelayOptions = {}) {
  const calls: Recorded[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body, headers: { ...(init?.headers as Record<string, string>) } });
    if (opts.failWith) return new Response(opts.failWith.body, { status: opts.failWith.status });
    if (url.endsWith("/models")) {
      return json({ object: "list", data: [{ id: "gpt-3.5-turbo" }, { id: "gpt-4o-mini" }, { id: "claude-sonnet-4-6" }, { id: "gemini-2.5-flash" }, { id: "deepseek-v3" }] });
    }
    if (url.includes("/chat/completions")) return chatHandler(body, opts);
    if (url.endsWith("/responses")) return responsesHandler(body);
    if (url.includes("/v1/messages")) return claudeHandler(url, body, opts);
    return new Response("not found", { status: 404 });
  };
  return { fetch: fetchImpl, calls };
}
