import { h, mount } from "../core/dom.js";
import { json } from "../core/format.js";
import { card, code, empty, input, loadable, pageHeader, time } from "../ui/components.js";

const LIMIT = 200;

/** The tenant's audit stream: the newest events first, with new ones arriving live. */
export default function activity(ctx) {
  const { api, live, roster } = ctx;
  const names = new Map(roster.map((a) => [a.id, a.name]));
  let events = [];
  let filter = "";
  const body = h("div", { class: "list" });

  const render = () => {
    const shown = events.filter((e) => !filter || e.topic.includes(filter) || e.aggregate_id.includes(filter));
    mount(body, shown.length ? shown.map((e) => h("details", { class: "row" },
      h("summary", { class: "row-main" },
        h("span", { class: "row-title" }, h("code", { text: e.topic })),
        h("span", { class: "row-meta" }, names.get(e.payload?.agentId) ?? null, h("span", { class: "mono", text: e.aggregate_id }), time(e.created_at))),
      code(json(e.payload ?? {})))) : empty({ icon: "activity", title: filter ? "No matching events" : "No recorded events" }));
  };

  const initial = loadable(ctx, () => api.get(`events?latest=${LIMIT}`, { signal: ctx.signal }), (rows) => {
    events = [...rows].reverse();
    render();
    return body;
  }, { lines: 8 });

  ctx.onDispose(live.subscribe((batch) => {
    events = [...[...batch].reverse(), ...events].slice(0, LIMIT);
    render();
  }));

  return h("div", { class: "page" },
    pageHeader({ title: "Activity", description: "Every change the kernel records, newest first. New events stream in." }),
    card({
      title: "Audit stream",
      actions: input({ type: "search", placeholder: "Filter by topic or id", "aria-label": "Filter events", onInput: (e) => { filter = e.target.value.trim(); render(); } }),
      flush: true,
      children: initial.el,
    }));
}
