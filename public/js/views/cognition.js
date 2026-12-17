import { h } from "../core/dom.js";
import { json } from "../core/format.js";
import { badge, button, card, empty, list, liveRefresh, loadable, pageHeader, row, when } from "../ui/components.js";

/** A run's stats as "key value" pairs, without dumping raw JSON into the list. */
function summary(stats) {
  if (!stats || typeof stats !== "object") return null;
  return Object.entries(stats).slice(0, 6).map(([key, value]) => `${key} ${typeof value === "object" ? json(value) : value}`).join(" · ");
}

function contradictionText(detail) {
  const about = [detail?.subject, detail?.attribute].filter((v) => typeof v === "string" && v).join(" · ");
  return about || (detail?.note ?? json(detail));
}

export default function cognition(ctx) {
  const { api, agent, navigate } = ctx;
  const base = `agents/${agent.id}/`;

  const runs = loadable(ctx, () => api.get(`${base}cognition/runs`, { signal: ctx.signal }), (rows) =>
    list(rows, (r) => row({ title: `${r.kind === "dream" ? "Reflection" : "Decay"} run`, meta: [badge(r.status), when(r.started_at), summary(r.stats)] }),
      empty({ icon: "sparkles", title: "No reflection runs", text: "Reflection consolidates memory and finds contradictions; decay lowers the strength of unused facts." })), { lines: 4 });

  const contradictions = loadable(ctx, () => api.get(`${base}memory/contradictions`, { signal: ctx.signal }), (rows) =>
    list(rows, (c) => row({ title: contradictionText(c.detail), meta: [badge(c.status)], onClick: () => navigate("graph") }),
      empty({ icon: "check", title: "No contradictions recorded" })), { lines: 3 });

  const run = (kind) => async () => {
    await api.post(`${base}cognition/run`, { kind });
    ctx.toast(kind === "dream" ? "Reflection queued" : "Decay queued", "ok");
    await runs.reload({ quiet: true });
  };

  liveRefresh(ctx, (e) => e.topic.startsWith("cognition.") || e.topic === "memory.contradiction_detected", () => {
    runs.reload({ quiet: true });
    contradictions.reload({ quiet: true });
  });

  return h("div", { class: "page" },
    pageHeader({
      title: "Reflection",
      description: `How ${agent.name} consolidates, forgets and reconciles what it knows.`,
      actions: [
        button({ label: "Run reflection", icon: "sparkles", variant: "primary", onClick: run("dream") }),
        button({ label: "Run decay", icon: "history", onClick: run("decay") }),
      ],
    }),
    h("div", { class: "grid-2" },
      card({ title: "Runs", flush: true, children: runs.el }),
      card({ title: "Contradictions", description: "Open conflicts show as red links in the graph.", flush: true, children: contradictions.el })));
}
