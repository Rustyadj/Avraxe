import { h, mount } from "../core/dom.js";
import {
  badge, button, card, check, confirmDialog, copyButton, empty, field, form, input, list, loadable, pageHeader, row, segmented, select, textarea,
} from "../ui/components.js";
import { setThemePreference, themePreference } from "../core/theme.js";
import { RUNTIMES } from "./agents.js";

export default function settings(ctx) {
  const { api, agent, refreshRoster, selectAgent } = ctx;
  const issued = h("div");

  const credentials = loadable(ctx, () => api.get(`agents/${agent.id}/principals`, { signal: ctx.signal }), (rows) =>
    list(rows, (p) => row({
      title: p.name,
      meta: [p.role, badge(p.credential_active ? "active" : "revoked")],
      actions: p.credential_active && button({
        label: "Revoke", size: "sm", variant: "danger",
        onClick: async () => {
          if (!(await confirmDialog({ title: `Revoke ${p.name}?`, message: "Every token for this credential stops working immediately.", confirmLabel: "Revoke", danger: true }))) return;
          await api.post(`principals/${p.id}/revoke`);
          ctx.toast("Credential revoked", "ok");
          await credentials.reload({ quiet: true });
        },
      }),
    }), empty({ icon: "key", title: "No agent credentials issued" })), { lines: 3 });

  const enabled = check("Agent enabled", { name: "enabled", checked: agent.enabled });

  return h("div", { class: "page" },
    pageHeader({ title: "Settings", description: `Configuration and credentials for ${agent.name}.` }),
    h("div", { class: "grid-2" },
      card({
        title: "Agent configuration",
        children: form({
          submitLabel: "Save configuration",
          children: [
            h("div", { class: "form-row" },
              field("Name", input({ name: "name", required: true, value: agent.name })),
              field("Role", input({ name: "role", required: true, value: agent.role }))),
            field("Personality", textarea({ name: "personality", required: true, value: agent.personality ?? "" })),
            h("div", { class: "form-row" },
              field("Runtime", select(RUNTIMES, { name: "runtime", value: agent.runtime })),
              field("Model", input({ name: "model", value: agent.model ?? "" }))),
            h("div", { class: "form-row" },
              field("Preferred channel", select(["text", "voice", "sms"], { name: "channel", value: agent.communications.channel })),
              field("Voice preference", input({ name: "voice", value: agent.communications.voice ?? "" }))),
            enabled,
          ],
          onSubmit: async (values, el) => {
            await api.patch(`agents/${agent.id}`, {
              name: values.name, role: values.role, personality: values.personality, runtime: values.runtime, model: values.model || null,
              enabled: el.elements.enabled.checked, communications: { channel: values.channel, voice: values.voice || null, recording: false },
            });
            await refreshRoster();
            ctx.toast("Configuration saved", "ok");
            selectAgent(agent.id);
          },
        }),
      }),
      h("div", { class: "stack" },
        card({ title: "Agent credentials", description: "Tokens bound to this agent.", flush: true, children: credentials.el }),
        card({
          title: "Issue a token",
          description: "The token is shown once. Store it somewhere safe.",
          children: h("div", { class: "stack" },
            form({
              submitLabel: "Issue token", submitIcon: "key", resetOnSuccess: true,
              children: h("div", { class: "form-row" },
                field("Label", input({ name: "name", required: true })),
                field("Access", select(["operator", "viewer"], { name: "role" }))),
              onSubmit: async (values) => {
                const credential = await api.post("principals", { ...values, agentId: agent.id });
                mount(issued, h("div", { class: "alert warn" },
                  h("div", { class: "stack" }, h("strong", { text: "Copy this token now; it will not be shown again." }), h("code", { class: "wrap-anywhere", text: credential.token })),
                  copyButton(credential.token)));
                await credentials.reload({ quiet: true });
              },
            }),
            issued),
        }),
        card({
          title: "Appearance",
          children: h("div", { class: "field" }, h("span", { text: "Theme" }), segmented({
            label: "Theme", value: themePreference(),
            options: [{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }],
            onChange: setThemePreference,
          })),
        }))));
}
