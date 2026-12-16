import { download, h, mount } from "../core/dom.js";
import { badge, button, card, code, empty, field, form, input, list, loadable, pageHeader, row, when } from "../ui/components.js";

export default function git(ctx) {
  const { api, agent, owner } = ctx;
  const base = `agents/${agent.id}/`;
  const preview = h("div", { class: "stack" });
  const revisions = loadable(ctx, () => api.get(`${base}knowledge/revisions`, { signal: ctx.signal }), (rows) =>
    list(rows, (r) => row({ title: h("span", null, `${r.project} · `, h("code", { text: r.revision })), meta: [r.paths.join(", "), when(r.recorded_at)] }),
      empty({ icon: "git", title: "No projections committed yet" })), { lines: 4 });

  return h("div", { class: "page" },
    pageHeader({ title: "Git knowledge", description: "Knowledge projected into repositories as AGENTS.md, and the revisions recorded." }),
    h("div", { class: "grid-2" },
      owner
        ? card({
            title: "Project projection",
            children: h("div", { class: "stack" },
              form({
                submitLabel: "Preview AGENTS.md", submitIcon: "book",
                children: [field("Project key", input({ name: "project", value: "agent", required: true, pattern: "[a-z0-9][a-z0-9_-]*" }), "Lowercase letters, digits, - and _")],
                onSubmit: async ({ project }) => {
                  const view = await api.get(`${base}knowledge/projection?project=${encodeURIComponent(project)}`);
                  mount(preview,
                    h("div", { class: "form-actions" }, badge(view.file, "info"),
                      button({ label: "Download", icon: "download", size: "sm", onClick: () => download(view.file, view.content, "text/markdown") })),
                    code(view.content));
                },
              }),
              preview),
          })
        : card({ children: empty({ icon: "git", title: "Projection is owner-only" }) }),
      card({ title: "Recorded revisions", flush: true, children: revisions.el })));
}
