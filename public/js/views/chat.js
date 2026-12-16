import { h, mount } from "../core/dom.js";
import { isAbort } from "../core/api.js";
import { button, empty, reportError, time } from "../ui/components.js";

const FINAL = new Set(["succeeded", "failed", "cancelled", "needs_review"]);
const THREAD = "console";
const POLL_MS = 750;
const POLL_LIMIT = 120;

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
});

export default function chat(ctx) {
  const { api, agent, signal } = ctx;
  const base = `agents/${agent.id}/`;
  const log = h("div", { class: "chat-log", role: "log", "aria-live": "polite", "aria-label": `Conversation with ${agent.name}` });
  const message = h("textarea", { name: "message", required: true, rows: 1, placeholder: `Message ${agent.name}…`, "aria-label": "Message" });
  const send = button({ label: "Send", icon: "send", variant: "primary", iconOnly: true, type: "submit" });
  const composer = h("form", { onSubmit: submit }, message, send);

  const answerOf = (task) => task.output?.answer ?? task.error ?? task.status;
  const exchange = (task) => [
    h("div", { class: "msg user" }, h("div", { class: "bubble", text: task.input.message }), h("small", null, time(task.created_at))),
    h("div", { class: ["msg", !FINAL.has(task.status) && "pending", (task.status === "failed" || task.error) && "failed"] },
      h("div", { class: "bubble", text: answerOf(task) }), h("small", null, agent.name)),
  ];

  async function history() {
    const rows = await api.get(`${base}tasks`, { signal });
    const turns = rows.filter((t) => t.kind === "chat" && t.input.threadKey === THREAD).reverse();
    mount(log, turns.length ? turns.map(exchange) : empty({ icon: "message", title: `Start a conversation with ${agent.name}`, text: "Messages run as tasks; the agent's answer appears here." }));
    log.scrollTop = log.scrollHeight;
  }

  async function ensureThread() {
    try {
      await api.get(`${base}threads/${THREAD}`, { signal });
    } catch (error) {
      if (isAbort(error)) throw error;
      await api.post(`${base}threads/${THREAD}`, { goal: "Continue the console conversation", nextAction: "Respond to the next message", expectedRevision: 0, status: "active" }, { signal });
    }
  }

  async function submit(event) {
    event.preventDefault();
    const text = message.value.trim();
    if (!text || send.disabled) return;
    send.disabled = true;
    try {
      await ensureThread();
      let task = await api.post(`${base}tasks`, { message: text, threadKey: THREAD, idempotencyKey: crypto.randomUUID() }, { signal });
      message.value = "";
      autosize();
      log.querySelector(".empty")?.remove();
      const [mine, reply] = exchange(task);
      log.append(mine, reply);
      log.scrollTop = log.scrollHeight;
      const bubble = reply.querySelector(".bubble");
      for (let i = 0; i < POLL_LIMIT && !FINAL.has(task.status); i += 1) {
        await sleep(POLL_MS, signal);
        task = await api.get(`tasks/${task.id}`, { signal });
        bubble.textContent = answerOf(task);
      }
      reply.classList.toggle("pending", !FINAL.has(task.status));
      reply.classList.toggle("failed", task.status === "failed" || !!task.error);
      log.scrollTop = log.scrollHeight;
    } catch (error) {
      reportError(error);
    } finally {
      send.disabled = false;
      if (!signal.aborted) message.focus();
    }
  }

  function autosize() {
    message.style.height = "auto";
    message.style.height = `${Math.min(200, message.scrollHeight)}px`;
  }
  message.addEventListener("input", autosize);
  message.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); composer.requestSubmit(); }
  });

  history().catch((error) => { if (!isAbort(error)) mount(log, empty({ icon: "alert", title: "The conversation could not load", text: error.message })); });
  queueMicrotask(() => message.focus());

  return h("div", { class: "chat" }, log,
    h("div", { class: "composer" }, composer,
      h("p", { class: "composer-hint", text: "Enter to send · Shift+Enter for a new line" })));
}
