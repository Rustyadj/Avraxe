import { h, mount } from "../core/dom.js";
import { dateTime } from "../core/format.js";
import {
  badge, button, card, confirmDialog, copyButton, empty, field, form, input, list, loadable, pageHeader, row, when,
} from "../ui/components.js";

export default function devices(ctx) {
  const { api } = ctx;
  const audit = h("div");
  const enrollment = h("div");

  const rows = loadable(ctx, () => api.get("devices", { signal: ctx.signal }), (all) =>
    list(all, (d) => row({
      title: d.name,
      meta: [badge(d.status), badge(d.online ? "online" : "offline", d.online ? "ok" : "")],
      actions: [
        button({ label: "Audit", size: "sm", onClick: () => showAudit(d) }),
        (d.status === "active" || d.status === "paused") && button({
          label: d.status === "active" ? "Pause" : "Resume", size: "sm",
          onClick: async () => { await api.post(`devices/${d.id}/${d.status === "active" ? "pause" : "resume"}`); await rows.reload({ quiet: true }); },
        }),
        (d.status === "active" || d.status === "paused") && button({
          label: "Revoke", size: "sm", variant: "danger",
          onClick: async () => {
            if (!(await confirmDialog({ title: `Revoke ${d.name}?`, message: "The device loses access immediately. It must be enrolled again to reconnect.", confirmLabel: "Revoke", danger: true }))) return;
            await api.post(`devices/${d.id}/revoke`);
            ctx.toast("Device revoked", "ok");
            await rows.reload({ quiet: true });
          },
        }),
      ],
    }), empty({ icon: "devices", title: "No enrolled devices", text: "Enroll a device with a one-time code." })), { lines: 4 });

  function showAudit(device) {
    mount(audit, card({
      title: `Audit · ${device.name}`, flush: true,
      children: loadable(ctx, () => api.get(`devices/${device.id}/audit`, { signal: ctx.signal }), (events) =>
        list(events, (e) => row({ title: e.event, meta: [when(e.at)] }), empty({ icon: "history", title: "No audit events" }))).el,
    }));
  }

  return h("div", { class: "page" },
    pageHeader({ title: "Devices", description: "Computers connected to this tenant through the connector." }),
    h("div", { class: "grid-main" },
      h("div", { class: "stack" }, card({ title: "Devices", flush: true, children: rows.el }), audit),
      card({
        title: "Enroll a device", description: "Create a one-time code, then run the installer on the device.",
        children: h("div", { class: "stack" },
          form({
            submitLabel: "Create one-time code", submitIcon: "key",
            children: [field("Device name", input({ name: "name", required: true }))],
            onSubmit: async (values) => {
              const entry = await api.post("device-enrollments", { ...values, grants: [] });
              mount(enrollment, h("div", { class: "alert info" },
                h("div", { class: "stack" },
                  h("strong", { class: "mono", text: entry.code }),
                  h("span", { class: "muted", text: `Expires ${dateTime(entry.expiresAt)}` })),
                copyButton(entry.code)));
            },
          }),
          enrollment,
          h("div", { class: "form-actions" },
            h("a", { class: "btn btn-sm", href: "/connector/install-linux.sh", download: true }, "Linux installer"),
            h("a", { class: "btn btn-sm", href: "/connector/install-windows.ps1", download: true }, "Windows installer"))),
      })));
}
