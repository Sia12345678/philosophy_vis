import {
  ChatError,
  readSSELines,
  type ChatChunk,
  type ChatMessage,
} from "./llm";

export const FREE_ROUND_LIMIT = 10;
const VISITOR_KEY = "philosophy_vis_visitor_id";

let cachedRemaining = FREE_ROUND_LIMIT;
let cachedBudgetExhausted = false;
let visitorIdCache = "";

function fallbackVisitorId(): string {
  const random = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `v-${random}`;
}

export function getVisitorId(): string {
  if (visitorIdCache) return visitorIdCache;
  try {
    const stored = localStorage.getItem(VISITOR_KEY);
    if (stored && /^[a-zA-Z0-9_-]{8,64}$/.test(stored)) {
      visitorIdCache = stored;
      return stored;
    }
  } catch {
    /* Storage can be unavailable. */
  }
  const id = `v-${crypto.randomUUID?.() ?? fallbackVisitorId()}`.replace(
    /[^a-zA-Z0-9_-]/g,
    "",
  );
  visitorIdCache = id;
  try {
    localStorage.setItem(VISITOR_KEY, id);
  } catch {
    /* Keep the in-memory id for this tab. */
  }
  return id;
}

export interface FreeStatus {
  available: boolean;
  remaining: number;
  limit: number;
  budgetExhausted: boolean;
}

export function getCachedFreeRemaining(): number {
  return cachedRemaining;
}

export function getCachedFreeBudgetExhausted(): boolean {
  return cachedBudgetExhausted;
}

export async function fetchFreeStatus(
  signal?: AbortSignal,
): Promise<FreeStatus> {
  try {
    const response = await fetch(
      `/api/chat/status?visitorId=${encodeURIComponent(getVisitorId())}`,
      { signal, credentials: "omit", referrerPolicy: "no-referrer" },
    );
    if (!response.ok) {
      return {
        available: false,
        remaining: 0,
        limit: FREE_ROUND_LIMIT,
        budgetExhausted: false,
      };
    }
    const payload = (await response.json()) as {
      available?: unknown;
      remaining?: unknown;
      limit?: unknown;
      budgetExhausted?: unknown;
      reason?: unknown;
    };
    cachedBudgetExhausted =
      payload.budgetExhausted === true || payload.reason === "budget";
    const payloadLimit = Number(payload.limit);
    const limit =
      Number.isFinite(payloadLimit) && payloadLimit > 0
        ? Math.floor(payloadLimit)
        : FREE_ROUND_LIMIT;
    const remaining = Number(payload.remaining);
    cachedRemaining = Number.isFinite(remaining)
      ? Math.max(0, Math.min(limit, Math.floor(remaining)))
      : limit;
    return {
      available: payload.available !== false && !cachedBudgetExhausted,
      remaining: cachedRemaining,
      limit,
      budgetExhausted: cachedBudgetExhausted,
    };
  } catch {
    return {
      available: false,
      remaining: 0,
      limit: FREE_ROUND_LIMIT,
      budgetExhausted: false,
    };
  }
}

export interface FreeChatOptions {
  systemPrompt: string;
  messages: ChatMessage[];
  signal: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  /** Share one id across a planning attempt and its repair request. */
  sessionId?: string;
}

export async function* streamFreeChat(
  options: FreeChatOptions,
): AsyncGenerator<ChatChunk> {
  let response: Response;
  try {
    response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        visitorId: getVisitorId(),
        sessionId: options.sessionId,
        systemPrompt: options.systemPrompt,
        messages: options.messages,
        temperature: options.temperature ?? 0.7,
        maxTokens: options.maxTokens ?? 900,
      }),
      signal: options.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch (error) {
    if (options.signal.aborted) throw error;
    throw new ChatError(
      "无法连接免费体验服务。请检查网络，或在 ⚙ 设置中填入自己的 API Key。",
      "network",
    );
  }

  const remainingHeader = Number(response.headers.get("X-Free-Remaining"));
  if (Number.isFinite(remainingHeader)) {
    cachedRemaining = Math.max(
      0,
      Math.min(FREE_ROUND_LIMIT, Math.floor(remainingHeader)),
    );
  }

  if (!response.ok) {
    let detail = "";
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === "string") detail = payload.error;
    } catch {
      /* Not JSON. */
    }
    if (response.status === 402 || detail === "free_budget_exhausted") {
      cachedBudgetExhausted = true;
      throw new ChatError(
        "免费体验已达到项目预算上限，请在 ⚙ 设置中填入自己的 API Key 继续。",
        "budget",
        402,
      );
    }
    if (response.status === 429) {
      cachedRemaining = 0;
      throw new ChatError(
        "免费体验已用完。请在 ⚙ 设置中填入自己的 API Key 继续对话。",
        "rate",
        429,
      );
    }
    if (response.status === 404) {
      throw new ChatError(
        "这个站点没有启用免费体验。请在 ⚙ 设置中填入自己的 API Key。",
        "network",
        404,
      );
    }
    throw new ChatError(
      `免费体验暂不可用（HTTP ${response.status}）${detail ? ` — ${detail}` : ""}`,
      "server",
      response.status,
    );
  }

  if (!response.body) {
    throw new ChatError("免费体验没有返回内容。", "unknown");
  }
  cachedBudgetExhausted = false;

  for await (const line of readSSELines(response.body)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      if (payload === "[DONE]") yield { delta: "", done: true };
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    const delta = (
      parsed as {
        choices?: Array<{ delta?: { content?: string } }>;
      }
    )?.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) {
      yield { delta, done: false };
    }
  }
  yield { delta: "", done: true };
}
