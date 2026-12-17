import { h, download } from "../core/dom.js";
import { json } from "../core/format.js";
import { badge, button, card, empty, list, loadable, pageHeader, row } from "../ui/components.js";

export default function procedures(ctx) {
  const { api, agent } = ctx;
  const base = `agents/${agent.id}/`;
  const rows = loadable(ctx, () => api.get(`${base}procedures`, { signal: ctx.signal }), (all) =>
    list(all, (p) => row({
      title: h("span", null, h("code", { text: p.procedure_key }), ` · version ${p.version}`),
      meta: [badge(p.status), p.strategy],
      actions: p.status === "approved" && button({
        label: "Download revision", icon: "download", size: "sm",
        onClick: async () => download("procedure.json", json(await api.get(`${base}procedures/${p.id}/export`)), "application/json"),
      }),
    }), empty({ icon: "book", title: "No procedures recorded", text: "Procedures the agent learns are proposed here for approval." })), { lines: 4 });
  return h("div", { class: "page" },
    pageHeader({ title: "Procedures", description: "Reusable strategies the agent has learned. Approved revisions can be exported." }),
    card({ title: "Procedures", flush: true, children: rows.el }));
}
