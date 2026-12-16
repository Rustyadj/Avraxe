import { h, mount } from "../core/dom.js";
import { dateTime } from "../core/format.js";
import { badge, button, card, code, empty, field, form, kv, loadable, pageHeader, select, textarea } from "../ui/components.js";

const NAMED_KEYS = {
  Enter: "Return", Backspace: "BackSpace", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left",
  ArrowRight: "Right", PageUp: "Prior", PageDown: "Next", " ": "space",
};
const PLAIN_KEY = /^(?:[A-Za-z0-9]|Delete|Escape|Tab|Home|End|Insert|F(?:[1-9]|1[0-2]))$/;
const REFRESH_MS = 650;
const MAX_QUEUED = 32;

export default function workstation(ctx) {
  const { api, agent, owner } = ctx;
  const base = `agents/${agent.id}/`;
  const desktopSlot = h("div");

  const status = loadable(ctx, () => api.get(`${base}workstation`, { signal: ctx.signal }), (view) => {
    const ws = view.workstation;
    mount(desktopSlot, owner && ws?.profile === "browser" ? desktopCard() : null);
    return h("div", { class: "card-body" }, kv([
      ["Workspace", ws?.workspace ?? (view.configured ? "Pending verification" : "Broker unavailable")],
      ["Status", badge(ws ? "verified" : view.configured ? "pending" : "unavailable")],
      ["Profile", ws?.profile],
      ["Verified", ws ? dateTime(ws.verified_at) : null],
    ]));
  });

  /* Terminal -------------------------------------------------------------- */

  let terminal = null;
  ctx.onDispose(() => terminal?.abort());
  const output = code("", { terminal: true, live: true });
  output.hidden = true;
  const stop = button({ label: "Cancel command", icon: "stop", disabled: true, onClick: () => terminal?.abort() });
  const terminalForm = form({
    submitLabel: "Run command", submitIcon: "terminal",
    secondary: stop,
    children: [field("Shell command", textarea({ name: "command", required: true, maxlength: 2000, placeholder: "pwd", rows: 3, class: "textarea mono" }))],
    onSubmit: async (values) => {
      const controller = new AbortController();
      terminal = controller;
      stop.disabled = false;
      output.hidden = false;
      output.textContent = "";
      try {
        for await (const event of api.ndjson(`${base}workstation/terminal`, { body: values, signal: controller.signal })) {
          if (event.type === "output") output.textContent += event.data;
          if (event.type === "exit") output.textContent += `\nExit ${event.exitCode}`;
          if (event.type === "error") output.textContent += `\n${event.error}`;
          output.scrollTop = output.scrollHeight;
        }
      } catch (failure) {
        if (controller.signal.aborted) output.textContent += "\nCancellation requested";
        else throw failure;
      } finally {
        if (terminal === controller) { terminal = null; stop.disabled = true; }
      }
    },
  });

  /* Desktop viewer -------------------------------------------------------- */

  let viewer = null;
  ctx.onDispose(() => closeDesktop());

  function desktopCard() {
    const frame = h("img", {
      class: "desktop-frame", alt: "Interactive agent desktop. Click to focus. Shift+Escape returns focus to the console.",
      tabindex: 0, draggable: "false", hidden: true,
    });
    const note = h("p", { class: "muted", role: "status" });
    const openButton = button({ label: "Open desktop", icon: "monitor", variant: "primary", onClick: () => openDesktop() });
    const closeButton = button({ label: "Close viewer", icon: "x", onClick: () => closeDesktop() });
    closeButton.hidden = true;
    const ui = { frame, note, openButton, closeButton };

    function openDesktop() {
      closeDesktop();
      viewer = { ui, controller: new AbortController(), path: `${base}workstation/desktop`, input: Promise.resolve(), queued: 0 };
      openButton.hidden = true;
      closeButton.hidden = false;
      note.textContent = "Opening desktop…";
      void refresh(viewer);
    }

    const point = (event) => {
      const bounds = frame.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(frame.width - 1, Math.floor(((event.clientX - bounds.left) * frame.width) / bounds.width))),
        y: Math.max(0, Math.min(frame.height - 1, Math.floor(((event.clientY - bounds.top) * frame.height) / bounds.height))),
      };
    };
    frame.addEventListener("pointerdown", (event) => {
      if (event.button > 2 || !viewer) return;
      event.preventDefault();
      frame.focus();
      viewer.pointerStart = point(event);
      frame.setPointerCapture(event.pointerId);
    });
    frame.addEventListener("pointerup", (event) => {
      const start = viewer?.pointerStart;
      if (!start || event.button > 2) return;
      delete viewer.pointerStart;
      const end = point(event);
      const moved = Math.hypot(end.x - start.x, end.y - start.y) > 4;
      if (event.button === 0 && moved) send({ kind: "drag", start, end });
      else send({ kind: "click", ...end, button: event.button + 1 });
    });
    frame.addEventListener("contextmenu", (event) => event.preventDefault());
    frame.addEventListener("wheel", (event) => {
      event.preventDefault();
      if (event.deltaY) send({ kind: "click", ...point(event), button: event.deltaY < 0 ? 4 : 5 });
    }, { passive: false });
    frame.addEventListener("keydown", (event) => {
      if (event.metaKey || event.isComposing) return;
      if (event.shiftKey && event.key === "Escape") { event.preventDefault(); closeButton.focus(); return; }
      if ([...event.key].length === 1 && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        send({ kind: "text", value: event.key });
      } else if (Object.hasOwn(NAMED_KEYS, event.key) || PLAIN_KEY.test(event.key)) {
        event.preventDefault();
        const modifiers = [event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift"].filter(Boolean);
        const key = NAMED_KEYS[event.key] ?? (event.key.length === 1 ? event.key.toLowerCase() : event.key);
        send({ kind: "key", key: [...modifiers, key].join("+") });
      }
    });

    return card({
      title: "Desktop", description: "Live view of the agent's browser workstation. Input goes to the remote desktop while the frame has focus.",
      actions: [openButton, closeButton],
      children: h("div", { class: "stack" }, note, frame),
    });
  }

  async function request(v, input) {
    try {
      return input
        ? await api.post(v.path, input, { signal: v.controller.signal })
        : await api.get(v.path, { signal: v.controller.signal });
    } catch (error) {
      throw Object.assign(new Error(error.message ?? "The desktop request failed"), { status: error.status, name: error.name });
    }
  }

  async function refresh(v) {
    try {
      await v.input;
      if (viewer !== v) return;
      v.refresh = request(v);
      const { frame, width, height, sessionId } = await v.refresh;
      if (viewer !== v) return;
      v.sessionId = sessionId;
      const bytes = Uint8Array.from(atob(frame), (c) => c.charCodeAt(0));
      const previous = v.image;
      v.image = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
      v.ui.frame.width = width;
      v.ui.frame.height = height;
      v.ui.frame.src = v.image;
      v.ui.frame.hidden = false;
      if (previous) URL.revokeObjectURL(previous);
      v.ui.note.textContent = "";
    } catch (failure) {
      if (viewer !== v) return;
      if (failure.status !== 409) {
        const message = failure.message;
        closeDesktop();
        v.ui.note.textContent = message;
        return;
      }
    }
    if (viewer === v) setTimeout(() => refresh(v), REFRESH_MS);
  }

  function send(input) {
    const v = viewer;
    if (!v?.sessionId || v.queued >= MAX_QUEUED) return;
    const sessionId = v.sessionId;
    v.queued += 1;
    v.input = v.input.then(async () => {
      await v.refresh?.catch(() => {});
      if (viewer === v && sessionId === v.sessionId) await request(v, { ...input, sessionId });
    }).catch((failure) => {
      if (viewer === v) v.ui.note.textContent = failure.message;
    }).finally(() => { v.queued -= 1; });
  }

  function closeDesktop() {
    const v = viewer;
    if (!v) return;
    viewer = null;
    v.controller.abort();
    if (v.image) URL.revokeObjectURL(v.image);
    v.ui.frame.removeAttribute("src");
    v.ui.frame.hidden = true;
    v.ui.openButton.hidden = false;
    v.ui.closeButton.hidden = true;
    v.ui.note.textContent = "";
  }

  return h("div", { class: "page" },
    pageHeader({ title: "Workstation", description: `${agent.name}'s persistent workspace, terminal and desktop.` }),
    h("div", { class: "grid-2" },
      h("div", { class: "stack" },
        card({ title: "Persistent workspace", flush: true, children: status.el }),
        owner && card({
          title: "Verify workspace", description: "Provision or re-verify the workspace with a profile.",
          children: form({
            submitLabel: "Verify workspace", submitIcon: "check",
            children: [field("Profile", select([["shell", "Shell"], ["browser", "Browser and desktop"], ["agents", "Agent runtimes"]], { name: "profile" }))],
            onSubmit: async (values) => {
              closeDesktop();
              await api.post(`${base}workstation`, values);
              ctx.toast("Workspace verified", "ok");
              await status.reload({ quiet: true });
            },
          }),
        })),
      owner
        ? card({ title: "Owner terminal", description: "Runs in the agent's workspace. Output streams as it arrives.", children: h("div", { class: "stack" }, terminalForm, output) })
        : card({ children: empty({ icon: "terminal", title: "Terminal is owner-only", text: "Ask a tenant owner to run commands in this workspace." }) })),
    desktopSlot);
}
