import { h, mount } from "../core/dom.js";
import { json } from "../core/format.js";
import {
  badge, button, card, code, empty, field, formDialog, input, list, liveRefresh, loadable, pageHeader, row, select, textarea, time, when,
} from "../ui/components.js";

export default function objectives(ctx) {
  const { api, agent, owner } = ctx;
  let selectedId = ctx.params.get("id");
  const detail = h("div", { class: "stack" });

  const rows = loadable(ctx, () => api.get("objectives?history=1", { signal: ctx.signal }), (all) => {
    const mine = all.filter((o) => !agent || o.planner_id === agent.id);
    return list(mine, (o) => row({
      title: o.goal,
      meta: [badge(o.stage), time(o.created_at)],
      selected: o.id === selectedId,
      onClick: () => open(o.id),
    }), empty({ icon: "target", title: "No objectives for this agent", text: owner ? "Assign one to start a verified plan." : null }));
  }, { lines: 5 });

  async function open(id) {
    selectedId = id;
    rows.reload({ quiet: true });
    const view = loadable(ctx, () => api.get(`objectives/${id}`, { signal: ctx.signal }), renderDetail, { lines: 6 });
    mount(detail, card({ title: "Evidence", description: "Acceptance, verified work, steps and history", flush: true, children: view.el }));
  }

  function renderDetail(view) {
    const o = view.objective;
    const entries = [
      ...view.recovery.verifiedWork.map((w) => row({ title: "Verified work", meta: [w.verifier, h("code", { text: w.evidence_id })] })),
      ...view.steps.map((s) => row({ title: s.step_key, meta: [s.stage && badge(s.stage), s.failure_code, s.verifier] })),
      ...view.events.map((e) => row({ title: e.event, meta: [when(e.recorded_at)], actions: null })),
    ];
    return [
      h("div", { class: "card-body" },
        h("div", { class: "stack" },
          h("p", { text: o.goal }),
          h("div", { class: "row-meta" }, badge(o.stage), o.evidence_id && h("span", null, "Acceptance ", h("code", { text: o.evidence_id }))))),
      entries.length ? h("div", { class: "list" }, entries) : empty({ icon: "history", title: "No recorded evidence" }),
      view.events.some((e) => e.detail) && h("div", { class: "card-body" },
        h("details", null, h("summary", { class: "muted", text: "Event details" }), code(json(view.events.map((e) => ({ event: e.event, at: e.recorded_at, detail: e.detail })))))),
    ];
  }

  async function create() {
    const capabilities = await api.get("operations/capabilities", { signal: ctx.signal });
    formDialog({
      title: "Assign an objective",
      description: "The planner works toward the goal; it completes only when the acceptance record is verified in memory.",
      submitLabel: "Queue objective",
      children: [
        field("Goal", textarea({ name: "goal", required: true, rows: 3 })),
        field("Planner", select([["external", "Native client"], ["hermes", "Hermes"], ["model", "Managed model"]],
          { name: "plannerMode", value: agent?.runtime === "hermes" ? "hermes" : "external" })),
        field("Allowed capabilities", select(capabilities.map(({ id }) => id), { name: "capabilities", multiple: true, required: true }), "Select one or more."),
        field("Acceptance text", input({ name: "content", required: true, placeholder: "Exact content to verify in memory" })),
        field("Acceptance source", input({ name: "source", placeholder: "Optional memory source" })),
      ],
      onSubmit: async (values, form) => {
        const allowedCapabilities = [...form.elements.capabilities.selectedOptions].map((o) => o.value);
        const created = await api.post(`agents/${agent.id}/objectives`, {
          goal: values.goal, plannerMode: values.plannerMode, allowedCapabilities, idempotencyKey: crypto.randomUUID(),
          acceptance: {
            capability: "memory.verify", objective: "Verify the expected record",
            parameters: { content: values.content, ...(values.source ? { source: values.source } : {}) },
          },
        });
        ctx.toast("Objective queued", "ok");
        await open(created.id);
      },
    });
  }

  liveRefresh(ctx, (e) => e.topic.startsWith("objective."), rows.reload);
  if (selectedId) open(selectedId);
  else mount(detail, card({ children: empty({ icon: "target", title: "Select an objective", text: "Its acceptance evidence, steps and history appear here." }) }));

  return h("div", { class: "page" },
    pageHeader({
      title: "Objectives",
      description: "Goals planned and executed by agents, complete only when independently verified.",
      actions: owner && agent && button({ label: "New objective", icon: "plus", variant: "primary", onClick: create }),
    }),
    h("div", { class: "grid-main" }, card({ title: agent ? `${agent.name}'s objectives` : "Objectives", flush: true, children: rows.el }), detail));
}
