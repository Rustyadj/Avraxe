import { h, mount } from "../core/dom.js";
import { json } from "../core/format.js";
import { badge, button, card, code, empty, list, liveRefresh, loadable, pageHeader, row, time } from "../ui/components.js";

export default function tasks(ctx) {
  const { api, agent, identity } = ctx;
  const receipt = h("div");
  let selectedId = null;

  const rows = loadable(ctx, () => api.get(`agents/${agent.id}/tasks`, { signal: ctx.signal }), (all) =>
    list(all, (t) => row({
      title: t.input.message,
      meta: [badge(t.status), t.runtime, t.kind, time(t.created_at)],
      selected: t.id === selectedId,
      onClick: () => inspect(t),
      actions: t.status === "queued" && identity.role !== "viewer" && button({
        label: "Cancel", size: "sm", variant: "danger",
        onClick: async () => { await api.post(`tasks/${t.id}/cancel`); ctx.toast("Task cancelled", "ok"); await rows.reload({ quiet: true }); },
      }),
    }), empty({ icon: "tasks", title: "No tasks", text: "Work the agent runs appears here." })), { lines: 6 });

  async function inspect(t) {
    selectedId = t.id;
    rows.reload({ quiet: true });
    mount(receipt, card({ title: "Receipt", description: t.kind === "operation" ? "Operation" : "Task",
      children: loadable(ctx, () => api.get(t.kind === "operation" ? `operations/${t.id}` : `tasks/${t.id}`, { signal: ctx.signal }),
        (data) => code(json(data)), { lines: 8 }).el }));
  }

  liveRefresh(ctx, (e) => e.topic.startsWith("task."), rows.reload);
  mount(receipt, card({ children: empty({ icon: "tasks", title: "Select a task", text: "Its full receipt appears here." }) }));

  return h("div", { class: "page" },
    pageHeader({
      title: "Execution",
      description: "The task queue and each run's receipt.",
      actions: button({ label: "Refresh", icon: "refresh", onClick: () => rows.reload({ quiet: true }) }),
    }),
    h("div", { class: "grid-main" }, card({ title: "Task queue", flush: true, children: rows.el }), receipt));
}
