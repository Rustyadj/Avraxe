import { h, mount } from "../core/dom.js";
import { decimal, localToIso } from "../core/format.js";
import {
  badge, button, card, empty, field, form, input, list, liveRefresh, loadable, pageHeader, row, textarea, when,
} from "../ui/components.js";
import { correctDialog } from "./memory-actions.js";

export default function memory(ctx) {
  const { api, agent, canWrite, navigate } = ctx;
  const base = `agents/${agent.id}/`;
  let query = {};
  const recallResults = h("div");

  const snapshot = loadable(ctx, () => api.get(`${base}memory?${new URLSearchParams(query)}`, { signal: ctx.signal }), (rows) =>
    list(rows, (m) => row({
      title: m.content,
      meta: [h("span", null, "Valid ", when(m.valid_from)), h("span", null, "known ", when(m.recorded_from)), m.source],
      actions: [
        button({ label: "Show in graph", icon: "graph", size: "sm", variant: "ghost", iconOnly: true, onClick: () => navigate("graph", { focus: m.id }) }),
        m.recorded_to === null && canWrite && button({ label: "Correct", icon: "edit", size: "sm", onClick: () => correctDialog(ctx, m, { onDone: refresh }) }),
      ],
    }), empty({ icon: "database", title: "No records at the selected times" })), { lines: 5 });

  const history = loadable(ctx, () => api.get(`${base}history`, { signal: ctx.signal }), (rows) =>
    list(rows, (m) => row({ title: m.content, meta: [when(m.recorded_from), m.reason] }), empty({ icon: "history", title: "No version history" })), { lines: 4 });

  function refresh() {
    snapshot.reload({ quiet: true });
    history.reload({ quiet: true });
  }

  liveRefresh(ctx, (e) => e.topic.startsWith("memory.") && e.payload?.agentId === agent.id, refresh, 600);

  const timeForm = form({
    submitLabel: "Inspect snapshot", submitIcon: "clock",
    className: "form-inline",
    children: h("div", { class: "form-row" },
      field("Valid at", input({ name: "validAt", type: "datetime-local" })),
      field("Known at", input({ name: "knownAt", type: "datetime-local" }))),
    onSubmit: async (values) => {
      query = Object.fromEntries(Object.entries({ validAt: localToIso(values.validAt), knownAt: localToIso(values.knownAt) }).filter(([, v]) => v));
      await snapshot.reload();
    },
  });

  return h("div", { class: "page" },
    pageHeader({
      title: "Memory",
      description: "Facts as they were valid and as they were known. Empty dates mean now.",
      actions: button({ label: "Open graph", icon: "graph", onClick: () => navigate("graph") }),
    }),
    h("div", { class: "grid-main" },
      h("div", { class: "stack" },
        card({ title: "Temporal snapshot", children: timeForm }),
        card({ title: "Records", flush: true, children: snapshot.el }),
        card({ title: "Version history", flush: true, children: history.el })),
      h("div", { class: "stack" },
        canWrite && card({
          title: "Record an observation",
          children: form({
            submitLabel: "Remember", submitIcon: "plus", resetOnSuccess: true,
            children: [
              field("Content", textarea({ name: "content", required: true })),
              field("Source", input({ name: "source", required: true })),
              field("Effective time", input({ name: "validFrom", type: "datetime-local" }), "Optional"),
            ],
            onSubmit: async (values) => {
              const validFrom = localToIso(values.validFrom);
              await api.post(`${base}memory`, { content: values.content, source: values.source, ...(validFrom ? { validFrom } : {}) });
              ctx.toast("Observation recorded", "ok");
              refresh();
            },
          }),
        }),
        card({
          title: "Recall",
          description: "Retrieve relevant records the way the agent does.",
          children: h("div", { class: "stack" },
            form({
              submitLabel: "Retrieve", submitIcon: "search",
              children: [field("Query", input({ name: "query", required: true }))],
              onSubmit: async (values) => {
                const data = await api.post(`${base}recall`, values);
                mount(recallResults,
                  h("div", { class: "row-meta" }, badge(`${data.mode} retrieval`, "info"), data.vectorUnavailable && h("span", { text: data.vectorUnavailable })),
                  list(data.results, (r) => row({
                    title: r.memory.content, meta: [r.memory.source, `score ${decimal(r.score, 3)}`],
                    onClick: () => navigate("graph", { focus: r.memory.id }),
                  }), empty({ icon: "search", title: "No relevant records" })));
              },
            }),
            recallResults),
        }))));
}
