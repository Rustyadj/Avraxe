import { h } from "../core/dom.js";
import { initials } from "../core/format.js";
import { badge, button, card, empty, field, form, input, list, pageHeader, row, select, textarea } from "../ui/components.js";

export const RUNTIMES = ["openai-compatible", "hermes", "codex", "claude"];

export default function agents(ctx) {
  const { api, roster, owner, agent: current, selectAgent, refreshRoster } = ctx;
  return h("div", { class: "page" },
    pageHeader({ title: "Agents", description: "Each agent keeps its own identity and knowledge, independent of the model it runs on." }),
    h("div", { class: owner ? "grid-main" : "stack" },
      card({
        title: "Roster", flush: true,
        children: list(roster, (a) => row({
          title: h("span", { class: "form-actions" }, h("span", { class: "avatar", "aria-hidden": "true" }, initials(a.name)), a.name),
          meta: [a.role, a.runtime, a.model, badge(a.enabled ? "enabled" : "disabled"), a.id === current?.id && badge("selected", "accent")],
          actions: [
            button({ label: "Open graph", icon: "graph", size: "sm", onClick: () => selectAgent(a.id, { route: "graph" }) }),
            owner && button({ label: "Configure", icon: "settings", size: "sm", onClick: () => selectAgent(a.id, { route: "settings" }) }),
          ],
        }), empty({ icon: "users", title: "No agents provisioned", text: owner ? "Create the first agent to begin." : null })),
      }),
      owner && card({
        title: "Create an agent",
        children: form({
          submitLabel: "Create agent", submitIcon: "plus",
          children: [
            field("Name", input({ name: "name", required: true, maxlength: 100 })),
            field("Role", input({ name: "role", required: true, maxlength: 200 })),
            field("Personality", textarea({ name: "personality", required: true, value: "Resourceful, accurate, independent", rows: 3 })),
            field("Runtime", select(RUNTIMES, { name: "runtime" })),
            field("Model", input({ name: "model", maxlength: 200, placeholder: "Required for a native runtime" })),
          ],
          onSubmit: async (values) => {
            const created = await api.post("agents", values);
            await refreshRoster();
            ctx.toast(`${created.name} created`, "ok");
            selectAgent(created.id, { route: "workstation" });
          },
        }),
      })));
}
