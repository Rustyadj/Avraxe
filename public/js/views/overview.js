import { h } from "../core/dom.js";
import { humanize, number } from "../core/format.js";
import { badge, button, card, empty, list, liveRefresh, loadable, row, stat, time } from "../ui/components.js";
import { EVENT_LABEL, changeEvents, describeEvent, snapshot } from "./graph/model.js";

const DONE = new Set(["VERIFIED_COMPLETE", "BLOCKED"]);

export default function overview(ctx) {
  const { api, agent, roster, navigate } = ctx;

  const data = loadable(ctx, async () => {
    const [objectives, awareness, graph] = await Promise.all([
      api.get("objectives?history=1", { signal: ctx.signal }),
      agent ? api.get(`agents/${agent.id}/awareness`, { signal: ctx.signal }) : null,
      agent ? api.get(`agents/${agent.id}/graph/timeline`, { signal: ctx.signal }) : null,
    ]);
    return { objectives, awareness, graph };
  }, ({ objectives, awareness, graph }) => {
    const now = Date.now();
    const snap = graph ? snapshot(graph, now, { axis: "valid", history: false }) : null;
    const facts = graph ? graph.nodes.filter((n) => n.memory && snap.state.get(n.id) === "live").length : null;
    const recent = graph ? changeEvents(graph, "recorded").slice(0, 6) : [];
    const byId = graph ? new Map(graph.nodes.map((n) => [n.id, n])) : null;
    const state = awareness?.state;
    const focus = state ? [
      ...state.goals.map((g) => ({ text: g.goal, kind: g.status })),
      ...state.blockers.map((b) => ({ text: b.detail, kind: "Blocker" })),
      ...state.pendingActions.map((p) => ({ text: p.action, kind: "Pending action" })),
    ] : [];

    return [
      h("div", { class: "stats" },
        stat({ label: "Agents", icon: "users", value: number(roster.length) }),
        stat({ label: "Active objectives", icon: "target", value: number(objectives.filter((o) => !DONE.has(o.stage)).length), hint: "In recent history" }),
        stat({ label: "Verified", icon: "check", value: number(objectives.filter((o) => o.stage === "VERIFIED_COMPLETE").length), hint: "In recent history" }),
        stat({ label: "Valid facts", icon: "database", value: facts === null ? "—" : number(facts),
          hint: snap ? `${number(snap.counts.contradictions)} open ${snap.counts.contradictions === 1 ? "conflict" : "conflicts"}` : "Select an agent" })),
      h("div", { class: "grid-main" },
        h("div", { class: "stack" },
          card({
            title: "Knowledge activity", description: agent ? `What ${agent.name} learned most recently` : null, flush: true,
            actions: agent && button({ label: "Open graph", icon: "graph", size: "sm", onClick: () => navigate("graph") }),
            children: list(recent, (event) => {
              const { title, relation } = describeEvent(event, byId);
              return row({
                title,
                meta: [badge(EVENT_LABEL[event.kind], event.kind === "contradiction" ? "danger" : event.kind === "added" ? "ok" : "info"), time(event.at), relation ?? event.detail],
                onClick: () => navigate("graph", { focus: event.nodeId }),
              });
            }, empty({ icon: "graph", title: "No knowledge yet", text: agent ? "Observations appear here as they are recorded." : "Select an agent." })),
          }),
          card({
            title: "Recent objectives", flush: true,
            actions: button({ label: "All objectives", size: "sm", variant: "ghost", onClick: () => navigate("objectives") }),
            children: list(objectives.slice(0, 6), (o) => row({
              title: o.goal, meta: [badge(o.stage), time(o.updated_at ?? o.created_at)],
              onClick: () => navigate("objectives", { id: o.id }),
            }), empty({ icon: "target", title: "No objectives", text: "Assigned objectives and their verification appear here." })),
          })),
        h("div", { class: "stack" },
          card({
            title: "Current focus", description: "Commitments, blockers and pending actions", flush: true,
            children: list(focus, (f) => row({ title: f.text, meta: [badge(humanize(f.kind), f.kind === "Blocker" ? "danger" : "")] }),
              empty({ icon: "check", title: agent ? "Nothing outstanding" : "Select an agent", text: agent ? "No current commitments or blockers." : null })),
          }),
          agent && card({
            title: agent.name, description: agent.role,
            children: h("dl", { class: "kv" },
              h("dt", null, "Runtime"), h("dd", null, agent.runtime),
              h("dt", null, "Model"), h("dd", null, agent.model ?? "Runtime default"),
              h("dt", null, "Status"), h("dd", null, badge(agent.enabled ? "enabled" : "disabled"))),
          }))),
    ];
  }, { lines: 6 });

  liveRefresh(ctx, (e) => e.topic.startsWith("objective.") || e.topic.startsWith("memory."), data.reload, 800);

  return h("div", { class: "page" },
    h("header", { class: "page-header" },
      h("div", null, h("h1", { text: "Overview" }), h("p", { text: agent ? `${agent.name} at a glance.` : "Your agents at a glance." }))),
    data.el);
}
