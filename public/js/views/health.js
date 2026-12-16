import { h } from "../core/dom.js";
import { probe } from "../core/api.js";
import { badge, button, card, list, loadable, pageHeader, row } from "../ui/components.js";

const CHECKS = [
  { path: "/healthz", label: "Liveness", hint: "The API process is serving requests" },
  { path: "/readyz", label: "Readiness", hint: "Dependencies such as the database are reachable" },
];
const LIVE = { live: "Streaming", paused: "Paused while hidden", reconnecting: "Reconnecting", unavailable: "Not available to this token", idle: "Connecting" };

export default function health(ctx) {
  const checks = loadable(ctx, () => Promise.all(CHECKS.map(async (c) => ({ ...c, result: await probe(c.path) }))), (results) =>
    list(results, (c) => row({
      title: c.label,
      meta: [h("code", { text: c.path }), c.hint],
      actions: badge(c.result.ok ? "healthy" : c.result.status ? `unavailable · HTTP ${c.result.status}` : "unreachable"),
    })), { lines: 2 });
  const stream = h("span");
  ctx.onDispose(ctx.live.onState((state) => stream.replaceChildren(badge(LIVE[state] ?? state, state === "live" ? "ok" : state === "reconnecting" ? "warn" : ""))));
  const timer = setInterval(() => { if (!document.hidden) checks.reload({ quiet: true }); }, 15_000);
  ctx.onDispose(() => clearInterval(timer));

  return h("div", { class: "page" },
    pageHeader({ title: "Health", description: "Service probes, re-checked every 15 seconds.", actions: button({ label: "Check now", icon: "refresh", onClick: () => checks.reload({ quiet: true }) }) }),
    card({ title: "Service", flush: true, children: checks.el }),
    card({ title: "Event stream", children: h("div", { class: "row-meta" }, stream, "The console follows the transactional outbox for live updates.") }));
}
