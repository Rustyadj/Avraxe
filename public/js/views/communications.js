import { h } from "../core/dom.js";
import { badge, card, confirmDialog, empty, field, form, input, kv, list, loadable, pageHeader, row, textarea, when } from "../ui/components.js";

export default function communications(ctx) {
  const { api, agent, owner } = ctx;
  const base = `agents/${agent.id}/`;
  const prefs = agent.communications;

  const status = loadable(ctx, () => api.get(`${base}communications`, { signal: ctx.signal }), (s) => [
    h("div", { class: "card-body" }, kv([
      ["Number", s.number ?? "Telnyx number unassigned"],
      ["Preferred channel", prefs.channel],
      ["Voice preference", prefs.voice],
      ["Recording", "Disabled"],
    ])),
    h("div", { class: "card-body" }, h("h3", { text: "Events" })),
    list(s.events, (e) => row({ title: `${e.kind} · ${e.state}`, meta: [e.direction, e.peer, when(e.created_at), e.content] }),
      empty({ icon: "phone", title: "No communication events" })),
    owner && s.outboundConfigured && h("div", { class: "card-body" },
      h("h3", { text: "Send an SMS" }),
      form({
        submitLabel: "Send authorized SMS", submitIcon: "send", resetOnSuccess: true,
        children: [
          field("Recipient", input({ name: "to", type: "tel", required: true })),
          field("Message", textarea({ name: "text", required: true, maxlength: 1600 })),
        ],
        onSubmit: async (values) => {
          if (!(await confirmDialog({ title: "Send this SMS?", message: `To ${values.to}. Messages cannot be recalled.`, confirmLabel: "Send" }))) {
            throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
          }
          await api.post(`${base}communications/sms`, { ...values, idempotencyKey: crypto.randomUUID() });
          ctx.toast("SMS sent", "ok");
          await status.reload({ quiet: true });
        },
      })),
  ], { lines: 4 });

  return h("div", { class: "page" },
    pageHeader({ title: "Communications", description: `${agent.name}'s channels. Calls are never recorded.` }),
    card({ title: "Channels", actions: badge(prefs.channel, "info"), flush: true, children: status.el }));
}
