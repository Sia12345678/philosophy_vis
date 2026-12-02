import type { Philosopher } from "../utils/types";
import {
  getProvider,
  loadSettings,
  loadSettingsState,
  saveSettings,
  clearSettings,
} from "./providers";
import { streamChat, ChatError, type ChatMessage } from "./llm";
import {
  fetchFreeStatus,
  getCachedFreeRemaining,
  getCachedFreeBudgetExhausted,
  streamFreeChat,
} from "./freeTrial";
import { buildSystemPrompt } from "./systemPrompt";
import {
  readProviderSettings,
  renderProviderSettingsForm,
  syncProviderFields,
} from "./settingsUi";

const REPO_URL = "https://github.com/Sia12345678/philosophy_vis";

interface PanelState {
  philosopher: Philosopher;
  messages: ChatMessage[];
  abort: AbortController | null;
  settingsOpen: boolean;
  freeRemaining: number;
  freeAvailable: boolean | null;
  freeBudgetExhausted: boolean;
}
export function mountChatPanel(
  p: Philosopher,
  container: HTMLElement,
): () => void {
  const state: PanelState = {
    philosopher: p,
    messages: [],
    abort: null,
    settingsOpen: false,
    freeRemaining: 10,
    freeAvailable: null,
    freeBudgetExhausted: false,
  };

  container.innerHTML = renderShell(p);
  const settingsEl = container.querySelector(".chat-settings") as HTMLElement;
  const messagesEl = container.querySelector(".chat-messages") as HTMLElement;
  const errorEl = container.querySelector(".chat-error") as HTMLElement;
  const form = container.querySelector(".chat-input-row") as HTMLFormElement;
  const textarea = container.querySelector(
    ".chat-textarea",
  ) as HTMLTextAreaElement;
  const sendBtn = container.querySelector(
    ".chat-send-btn",
  ) as HTMLButtonElement;
  const settingsToggle = container.querySelector(
    ".chat-settings-toggle",
  ) as HTMLButtonElement;
  const freeBadge = container.querySelector(
    ".chat-free-badge",
  ) as HTMLElement;

  function updateFreeBadge(): void {
    if (loadSettings()) {
      freeBadge.hidden = true;
      return;
    }
    freeBadge.hidden = false;
    if (state.freeBudgetExhausted) {
      freeBadge.textContent = "免费体验已暂停（项目预算用尽）";
    } else if (state.freeAvailable === false) {
      freeBadge.textContent = "免费体验不可用";
    } else if (state.freeRemaining <= 0) {
      freeBadge.textContent = "免费体验已用完";
    } else {
      freeBadge.textContent = `免费体验 · 剩余 ${state.freeRemaining} 轮`;
    }
    freeBadge.classList.toggle(
      "is-empty",
      state.freeBudgetExhausted || state.freeRemaining <= 0,
    );
  }

  async function refreshFreeStatus(): Promise<void> {
    const status = await fetchFreeStatus();
    state.freeAvailable = status.available;
    state.freeRemaining = status.remaining;
    state.freeBudgetExhausted = status.budgetExhausted;
    updateFreeBadge();
  }

  function renderSettings(): void {
    settingsEl.innerHTML = `<p class="chat-free-hint">
        不填 Key 也可以直接对话：新用户有 10 轮免费体验；项目总预算用尽后会暂停免费体验。
        免费体验用完后，在这里填入自己的 API Key 即可继续。免费请求由项目服务器代理，只记录剩余轮数和全局预算估算，不保存对话内容。
      </p>${renderProviderSettingsForm(loadSettingsState(), {
      provider: "Provider",
      apiKey: "API Key",
      model: "Model",
      baseUrl: "Base URL",
      remember: "在此浏览器记住 Key",
      save: "保存",
      clear: "清除",
    })}
      <p class="chat-privacy-hint">
        默认只在当前标签页的 sessionStorage 中保留 Key;勾选“记住”后才写入 localStorage。
        填入自己的 Key 后，路线和对话请求由浏览器直连模型服务商，不经过本项目服务器；
        免费体验请求由项目服务器代理，只记录剩余轮数和全局预算估算，不保存对话内容。切换 Provider 会清空当前 Key。
        建议使用设置了消费上限的专用 Key。代码可在
        <a href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub</a> 审计。
      </p>`;
    wireSettingsForm();
  }

  function wireSettingsForm(): void {
    const form = settingsEl.querySelector(
      "form.provider-settings-form",
    ) as HTMLFormElement | null;
    if (!form) return;
    form
      .querySelector<HTMLSelectElement>('select[name="provider"]')
      ?.addEventListener("change", () => syncProviderFields(form));
    syncProviderFields(form);

    const saveBtn = settingsEl.querySelector(
      ".chat-settings-save",
    ) as HTMLButtonElement | null;
    const clearBtn = settingsEl.querySelector(
      ".chat-settings-clear",
    ) as HTMLButtonElement | null;

    saveBtn?.addEventListener("click", (e) => {
      e.preventDefault();
      const parsed = readProviderSettings(form);
      if ("error" in parsed) {
        showError(parsed.error);
        return;
      }
      saveSettings(parsed.value.settings, parsed.value.remember);
      state.settingsOpen = false;
      settingsEl.hidden = true;
      hideError();
      updateFreeBadge();
      textarea.focus();
    });

    clearBtn?.addEventListener("click", (e) => {
      e.preventDefault();
      clearSettings();
      void refreshFreeStatus();
      renderSettings();
    });
  }

  function showError(msg: string): void {
    errorEl.textContent = msg;
    errorEl.hidden = false;
  }
  function hideError(): void {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }

  function appendMessageEl(role: ChatMessage["role"], text: string): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = `chat-msg chat-msg-${role}`;
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble";
    bubble.textContent = text;
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return bubble;
  }

  function setBusy(busy: boolean): void {
    textarea.disabled = busy;
    sendBtn.textContent = busy ? "■" : "↑";
    sendBtn.classList.toggle("is-stop", busy);
    sendBtn.setAttribute("aria-label", busy ? "停止" : "发送");
  }

  async function send(text: string): Promise<void> {
    const settings = loadSettings();
    if (!settings && state.freeBudgetExhausted) {
      state.settingsOpen = true;
      settingsEl.hidden = false;
      renderSettings();
      showError(
        "免费体验已达到项目预算上限，请在 ⚙ 设置中填入自己的 API Key 继续。",
      );
      return;
    }
    if (
      !settings &&
      (state.freeAvailable === false || state.freeRemaining <= 0)
    ) {
      state.settingsOpen = true;
      settingsEl.hidden = false;
      renderSettings();
      showError(
        state.freeAvailable === false
          ? "免费体验暂不可用，请在 ⚙ 设置中填入自己的 API Key。"
          : "免费体验已用完，请在 ⚙ 设置中填入自己的 API Key。",
      );
      return;
    }
    const provider = settings ? getProvider(settings.providerId) : null;
    if (settings && !provider) {
      showError("provider 配置丢失,请重新设置");
      return;
    }

    hideError();
    state.messages.push({ role: "user", content: text });
    appendMessageEl("user", text);

    const bubble = appendMessageEl("assistant", "");
    bubble.classList.add("is-streaming");
    let acc = "";

    const ctrl = new AbortController();
    state.abort = ctrl;
    setBusy(true);

    try {
      const systemPrompt = buildSystemPrompt(state.philosopher);
      const stream =
        settings && provider
          ? streamChat({
              provider,
              baseUrl: settings.baseUrl,
              apiKey: settings.apiKey,
              model: settings.model,
              systemPrompt,
              messages: state.messages,
              signal: ctrl.signal,
            })
          : streamFreeChat({
              systemPrompt,
              messages: state.messages,
              signal: ctrl.signal,
            });
      for await (const chunk of stream) {
        if (chunk.delta) {
          acc += chunk.delta;
          bubble.textContent = acc;
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
        if (chunk.done) break;
      }
      if (acc) {
        state.messages.push({ role: "assistant", content: acc });
      } else {
        bubble.parentElement?.remove();
      }
      if (!settings) {
        state.freeRemaining = getCachedFreeRemaining();
        state.freeBudgetExhausted = getCachedFreeBudgetExhausted();
        updateFreeBadge();
      }
    } catch (err) {
      if (ctrl.signal.aborted) {
        if (acc) {
          state.messages.push({ role: "assistant", content: acc });
        } else {
          bubble.parentElement?.remove();
        }
      } else if (err instanceof ChatError) {
        bubble.parentElement?.remove();
        if (!settings) {
          state.freeRemaining = getCachedFreeRemaining();
          state.freeBudgetExhausted = getCachedFreeBudgetExhausted();
          if (err.status === 404) state.freeAvailable = false;
          updateFreeBadge();
          if (
            err.status === 404 ||
            err.status === 402 ||
            err.status === 429 ||
            err.kind === "budget"
          ) {
            state.settingsOpen = true;
            settingsEl.hidden = false;
            renderSettings();
          }
        }
        const hint = !settings
          ? err.message
          : err.kind === "auth"
            ? "Key 无效或已撤销,请检查"
            : err.kind === "rate"
              ? "请求过频或额度耗尽,稍后再试"
              : err.message;
        showError(hint);
        // pop user message back so they can retry without retyping
        state.messages.pop();
      } else {
        bubble.parentElement?.remove();
        showError(err instanceof Error ? err.message : String(err));
        state.messages.pop();
      }
    } finally {
      bubble.classList.remove("is-streaming");
      state.abort = null;
      setBusy(false);
    }
  }

  // Wire UI events
  settingsToggle.addEventListener("click", (e) => {
    e.preventDefault();
    state.settingsOpen = !state.settingsOpen;
    settingsEl.hidden = !state.settingsOpen;
    if (state.settingsOpen) renderSettings();
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (state.abort) {
      state.abort.abort();
      return;
    }
    const text = textarea.value.trim();
    if (!text) return;
    textarea.value = "";
    void send(text);
  });

  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  updateFreeBadge();
  void refreshFreeStatus();

  // Unmount: abort any running stream
  return () => {
    state.abort?.abort();
    state.abort = null;
    state.messages = [];
    container.innerHTML = "";
  };
}

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&"
      ? "&amp;"
      : c === "<"
      ? "&lt;"
      : c === ">"
      ? "&gt;"
      : c === '"'
      ? "&quot;"
      : "&#39;",
  );
}

function renderShell(p: Philosopher): string {
  return `
    <div class="chat-header">
      <span class="chat-title">💬 与 ${escape(p.name_zh)} 对话</span>
      <span class="chat-free-badge" hidden></span>
      <button type="button" class="chat-settings-toggle" aria-label="设置">⚙</button>
    </div>
    <div class="chat-settings" hidden></div>
    <div class="chat-error" hidden role="alert"></div>
    <div class="chat-messages" aria-live="polite"></div>
    <form class="chat-input-row">
      <textarea class="chat-textarea" rows="2" placeholder="输入消息,Enter 发送 / Shift+Enter 换行"></textarea>
      <button type="submit" class="chat-send-btn" aria-label="发送">↑</button>
    </form>
  `;
}
