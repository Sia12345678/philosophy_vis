interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
}

interface Env {
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
  FREE_TRIAL?: KVNamespace;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_BASE_URL?: string;
  DEEPSEEK_MODEL?: string;
  FREE_BUDGET_CNY?: string;
  FREE_BUDGET_MICRO_USD?: string;
}

const FREE_ROUNDS = 10;
const IP_DAILY_ROUNDS = 30;
const VISITOR_PREFIX = "v:";
const IP_PREFIX = "ip:";
const SESSION_PREFIX = "s:";
const SESSION_TTL_SECONDS = 900;
const MAX_MESSAGES = 24;
const MAX_MESSAGE_CHARS = 4000;
const MAX_SYSTEM_CHARS = 12000;
const DEFAULT_FREE_BUDGET_CNY = 10;
const USD_CNY = 6.66;
// Conservative DeepSeek Flash peak prices. The live model may be cheaper at
// off-peak times or when the prompt cache hits, but this budget should stop
// slightly early rather than overshoot the CNY 10 cap.
const INPUT_MICRO_USD_PER_TOKEN = 0.3;
const OUTPUT_MICRO_USD_PER_TOKEN = 1.2;
const ESTIMATE_TOKEN_OVERHEAD = 256;
const BUDGET_KEY = "budget:spent_microusd";

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "X-Free-Remaining, X-Free-Limit",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(
  request: Request,
  status: number,
  payload: unknown,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

function readVisitorId(value: unknown): string {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[a-zA-Z0-9_-]{8,64}$/.test(id) ? id : "";
}

async function hashValue(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

async function readCount(
  kv: KVNamespace | undefined,
  key: string,
): Promise<number> {
  if (!kv) return 0;
  try {
    const raw = await kv.get(key);
    const count = Number(raw ?? 0);
    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  } catch {
    return 0;
  }
}

async function bumpCount(
  kv: KVNamespace | undefined,
  key: string,
  current: number,
  expirationTtl?: number,
): Promise<number> {
  const next = current + 1;
  if (!kv) return next;
  try {
    await kv.put(
      key,
      String(next),
      expirationTtl ? { expirationTtl } : undefined,
    );
  } catch {
    /* A KV miss must not break a paid request. */
  }
  return next;
}

function freeBudgetMicroUsd(env: Env): number {
  const override = Number(env.FREE_BUDGET_MICRO_USD);
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  const configuredCny = Number(env.FREE_BUDGET_CNY);
  const budgetCny =
    Number.isFinite(configuredCny) && configuredCny > 0
      ? configuredCny
      : DEFAULT_FREE_BUDGET_CNY;
  return Math.max(1, Math.floor((budgetCny / USD_CNY) * 1_000_000));
}

function estimateRequestMicroUsd(
  systemPrompt: string,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
): number {
  // One character is treated as one input token. That is deliberately
  // pessimistic for mixed Chinese/English prompts. Output is reserved at the
  // requested max_tokens, not the eventual completion length.
  const inputTokens =
    systemPrompt.length +
    messages.reduce((total, message) => total + message.content.length, 0) +
    ESTIMATE_TOKEN_OVERHEAD;
  return Math.ceil(
    inputTokens * INPUT_MICRO_USD_PER_TOKEN +
      maxTokens * OUTPUT_MICRO_USD_PER_TOKEN,
  );
}

async function readBudgetSpent(
  kv: KVNamespace | undefined,
): Promise<number | null> {
  if (!kv) return null;
  try {
    const spent = Number((await kv.get(BUDGET_KEY)) ?? 0);
    return Number.isFinite(spent) && spent > 0 ? Math.floor(spent) : 0;
  } catch {
    return null;
  }
}

async function reserveBudget(
  kv: KVNamespace | undefined,
  env: Env,
  costMicroUsd: number,
): Promise<"reserved" | "exhausted" | "unavailable"> {
  const spent = await readBudgetSpent(kv);
  if (spent === null || !kv) return "unavailable";
  const limit = freeBudgetMicroUsd(env);
  if (spent + costMicroUsd > limit) {
    try {
      // Close the remaining sliver so status reports the pause immediately.
      // If the owner later raises the budget, the old limit becomes the new
      // starting point and the free trial can resume.
      await kv.put(BUDGET_KEY, String(Math.max(spent, limit)));
      return "exhausted";
    } catch {
      return "unavailable";
    }
  }
  try {
    await kv.put(BUDGET_KEY, String(spent + costMicroUsd));
    return "reserved";
  } catch {
    return "unavailable";
  }
}

async function refundBudget(
  kv: KVNamespace | undefined,
  costMicroUsd: number,
): Promise<void> {
  const spent = await readBudgetSpent(kv);
  if (spent === null || !kv) return;
  try {
    await kv.put(BUDGET_KEY, String(Math.max(0, spent - costMicroUsd)));
  } catch {
    /* The upstream call already failed; keep the safe over-reservation. */
  }
}

async function ipKeyFor(request: Request): Promise<string> {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "unknown";
  return `${IP_PREFIX}${await hashValue(`${ip}|${todayKey()}`)}`;
}

function validMessages(value: unknown): Array<{ role: string; content: string }> | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGES) {
    return null;
  }
  const messages: Array<{ role: string; content: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    const role = record.role;
    const content = record.content;
    if (role !== "user" && role !== "assistant") return null;
    if (typeof content !== "string" || !content.trim()) return null;
    if (content.length > MAX_MESSAGE_CHARS) return null;
    messages.push({ role, content });
  }
  return messages;
}

async function handleStatus(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const visitorId = readVisitorId(url.searchParams.get("visitorId"));
  if (!visitorId) {
    return jsonResponse(request, 200, {
      remaining: FREE_ROUNDS,
      limit: FREE_ROUNDS,
    });
  }
  if (!env.FREE_TRIAL) {
    return jsonResponse(request, 503, { error: "free_trial_unavailable" });
  }
  const spent = await readBudgetSpent(env.FREE_TRIAL);
  if (spent === null) {
    return jsonResponse(request, 503, { error: "free_budget_unavailable" });
  }
  const budgetExhausted = spent >= freeBudgetMicroUsd(env);
  const used = await readCount(env.FREE_TRIAL, `${VISITOR_PREFIX}${visitorId}`);
  return jsonResponse(request, 200, {
    available: !budgetExhausted,
    remaining: Math.max(0, FREE_ROUNDS - used),
    limit: FREE_ROUNDS,
    budgetExhausted,
    reason: budgetExhausted ? "budget" : undefined,
  });
}

async function handleChat(request: Request, env: Env): Promise<Response> {
  if (!env.DEEPSEEK_API_KEY) {
    return jsonResponse(request, 503, { error: "free_trial_not_configured" });
  }
  if (!env.FREE_TRIAL) {
    return jsonResponse(request, 503, { error: "free_trial_unavailable" });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(request, 400, { error: "invalid_json" });
  }

  const visitorId = readVisitorId(body.visitorId);
  if (!visitorId) {
    return jsonResponse(request, 400, { error: "invalid_visitor" });
  }
  const sessionId = readVisitorId(body.sessionId);
  const messages = validMessages(body.messages);
  if (!messages) {
    return jsonResponse(request, 400, { error: "invalid_messages" });
  }
  const systemPrompt =
    typeof body.systemPrompt === "string"
      ? body.systemPrompt.slice(0, MAX_SYSTEM_CHARS)
      : "";
  if (!systemPrompt) {
    return jsonResponse(request, 400, { error: "missing_system_prompt" });
  }
  const temperature = Math.max(
    0,
    Math.min(1.2, Number(body.temperature ?? 0.7) || 0.7),
  );
  const maxTokens = Math.max(
    64,
    Math.min(3000, Math.floor(Number(body.maxTokens ?? 900) || 900)),
  );

  // A trail-planning round may need a repair request when the model's first
  // JSON fails validation. Both requests share one session id so the visitor
  // is still charged exactly one round for the planning attempt.
  const sessionKey = sessionId
    ? `${SESSION_PREFIX}${visitorId}:${sessionId}`
    : "";
  let sessionUses = 0;
  if (sessionKey) {
    try {
      sessionUses = Number((await env.FREE_TRIAL.get(sessionKey)) ?? 0) || 0;
    } catch {
      sessionUses = 0;
    }
  }
  // Only the second request in a planning session is free: that is the
  // repair attempt after malformed JSON. Reusing a session id further does
  // not bypass the quota.
  const sessionRepair = sessionUses === 1;

  const visitorKey = `${VISITOR_PREFIX}${visitorId}`;
  const used = await readCount(env.FREE_TRIAL, visitorKey);
  if (used >= FREE_ROUNDS && !sessionRepair) {
    return jsonResponse(
      request,
      429,
      { error: "free_limit_reached" },
      { "X-Free-Remaining": "0", "X-Free-Limit": String(FREE_ROUNDS) },
    );
  }

  const ipKey = await ipKeyFor(request);
  const ipUsed = await readCount(env.FREE_TRIAL, ipKey);
  if (ipUsed >= IP_DAILY_ROUNDS && !sessionRepair) {
    return jsonResponse(request, 429, { error: "daily_limit_reached" });
  }

  const estimatedMicroUsd = estimateRequestMicroUsd(
    systemPrompt,
    messages,
    maxTokens,
  );
  const reservation = await reserveBudget(
    env.FREE_TRIAL,
    env,
    estimatedMicroUsd,
  );
  if (reservation === "unavailable") {
    return jsonResponse(request, 503, { error: "free_budget_unavailable" });
  }
  if (reservation === "exhausted") {
    return jsonResponse(
      request,
      402,
      { error: "free_budget_exhausted" },
      { "X-Free-Remaining": String(Math.max(0, FREE_ROUNDS - used)) },
    );
  }

  const baseUrl = (env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(
    /\/+$/,
    "",
  );
  let upstream: Response;
  try {
    upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || "deepseek-chat",
        stream: true,
        temperature,
        max_tokens: maxTokens,
        messages: [{ role: "system", content: systemPrompt }, ...messages],
      }),
    });
  } catch {
    await refundBudget(env.FREE_TRIAL, estimatedMicroUsd);
    return jsonResponse(request, 502, { error: "upstream_unreachable" });
  }

  if (!upstream.ok) {
    await refundBudget(env.FREE_TRIAL, estimatedMicroUsd);
    let detail = "";
    try {
      detail = (await upstream.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    return jsonResponse(
      request,
      502,
      { error: "upstream_error", status: upstream.status, detail },
    );
  }

  let nextUsed = used;
  if (!sessionRepair) {
    nextUsed = await bumpCount(env.FREE_TRIAL, visitorKey, used);
    await bumpCount(env.FREE_TRIAL, ipKey, ipUsed, 172800);
    if (sessionKey) {
      try {
        await env.FREE_TRIAL.put(sessionKey, String(Math.min(3, sessionUses + 1)), {
          expirationTtl: SESSION_TTL_SECONDS,
        });
      } catch {
        /* The answer already succeeded; do not fail it over bookkeeping. */
      }
    }
  } else if (sessionKey) {
    try {
      await env.FREE_TRIAL.put(sessionKey, "2", {
        expirationTtl: SESSION_TTL_SECONDS,
      });
    } catch {
      /* The repair answer already succeeded. */
    }
  }
  const remaining = Math.max(0, FREE_ROUNDS - nextUsed);

  return new Response(upstream.body, {
    status: 200,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Free-Remaining": String(remaining),
      "X-Free-Limit": String(FREE_ROUNDS),
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/chat/status") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(request),
        });
      }
      if (request.method !== "GET") {
        return jsonResponse(request, 405, { error: "method_not_allowed" });
      }
      return handleStatus(request, env);
    }
    if (url.pathname === "/api/chat") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(request),
        });
      }
      if (request.method !== "POST") {
        return jsonResponse(request, 405, { error: "method_not_allowed" });
      }
      return handleChat(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
