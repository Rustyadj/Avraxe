import { h } from "../core/dom.js";
import { isAbort } from "../core/api.js";
import { dateTime, fullDateTime, humanize, relative } from "../core/format.js";
import { icon } from "./icons.js";

/* Feedback ---------------------------------------------------------------- */

export function toast(message, tone = "info") {
  const host = document.getElementById("toasts");
  if (!host) return;
  const glyph = tone === "danger" ? "alert" : tone === "ok" ? "check" : "info";
  const close = () => el.remove();
  const el = h("div", { class: ["toast", tone], role: tone === "danger" ? "alert" : "status" },
    icon(glyph, 16), h("p", { text: message }),
    h("button", { class: "btn btn-ghost btn-icon btn-sm", type: "button", "aria-label": "Dismiss", onClick: close }, icon("x", 14)));
  host.append(el);
  setTimeout(close, tone === "danger" ? 8000 : 4500);
}

/** Report a failed action, quietly ignoring cancellations. */
export function reportError(error) {
  if (isAbort(error)) return;
  toast(error?.message ?? String(error), "danger");
}

/* Controls ---------------------------------------------------------------- */

/**
 * A button whose async handler disables it while running and reports failures,
 * so no view hand-rolls busy states or error plumbing.
 */
export function button({ label, icon: glyph, variant, size, onClick, title, type = "button", disabled, iconOnly, pressed, ...rest }) {
  const el = h("button", {
    type, title: title ?? (iconOnly ? label : undefined), disabled,
    "aria-label": iconOnly ? label : undefined, "aria-pressed": pressed === undefined ? undefined : String(pressed),
    class: ["btn", variant && `btn-${variant}`, size && `btn-${size}`, iconOnly && "btn-icon"],
    ...rest,
  }, glyph && icon(glyph, size === "sm" ? 14 : 16), iconOnly ? null : label);
  if (onClick) {
    el.addEventListener("click", async (event) => {
      if (el.getAttribute("aria-busy") === "true") return;
      el.setAttribute("aria-busy", "true");
      el.disabled = true;
      try { await onClick(event); } catch (error) { reportError(error); } finally {
        el.removeAttribute("aria-busy");
        if (el.isConnected) el.disabled = !!disabled;
      }
    });
  }
  return el;
}

export function segmented({ options, value, onChange, label }) {
  const group = h("div", { class: "segmented", role: "group", "aria-label": label });
  const buttons = options.map((option) => h("button", {
    type: "button", "aria-pressed": String(option.value === value), title: option.title,
    onClick: () => {
      for (const b of buttons) b.setAttribute("aria-pressed", String(b === buttonFor(option.value)));
      onChange(option.value);
    },
  }, option.label));
  const buttonFor = (v) => buttons[options.findIndex((o) => o.value === v)];
  group.append(...buttons);
  group.setValue = (v) => { for (const [i, b] of buttons.entries()) b.setAttribute("aria-pressed", String(options[i].value === v)); };
  return group;
}

export const input = (props) => h("input", { class: "input", ...props });
export const textarea = (props) => h("textarea", { class: "textarea", ...props });
export function select(options, props = {}) {
  const { value, ...rest } = props;
  const el = h("select", { class: "select", ...rest },
    options.map((option) => {
      const [v, text] = Array.isArray(option) ? option : [option, option];
      return h("option", { value: v, selected: value !== undefined && String(value) === String(v) }, text);
    }));
  return el;
}
export const check = (label, props) => h("label", { class: "check" }, h("input", { type: "checkbox", ...props }), label);

export function field(label, control, hint) {
  return h("label", { class: "field" }, h("span", { text: label }), control, hint && h("small", { text: hint }));
}

/**
 * A form that collects values, disables its submit button while the handler
 * runs and shows the failure inline. `onSubmit(values, form)`.
 */
export function form({ onSubmit, children, submitLabel = "Save", submitIcon, secondary, resetOnSuccess = false, className }) {
  const error = h("div", { class: "alert danger", role: "alert", hidden: true });
  const submit = h("button", { class: "btn btn-primary", type: "submit" }, submitIcon && icon(submitIcon, 16), submitLabel);
  const el = h("form", { class: ["form", className], novalidate: false }, children, error,
    h("div", { class: "form-actions" }, submit, secondary));
  el.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
    try {
      await onSubmit(Object.fromEntries(new FormData(el)), el);
      if (resetOnSuccess && el.isConnected) el.reset();
    } catch (failure) {
      if (!isAbort(failure)) {
        error.textContent = failure?.message ?? String(failure);
        error.hidden = false;
      }
    } finally {
      submit.disabled = false;
      submit.removeAttribute("aria-busy");
    }
  });
  return el;
}

/* Layout ------------------------------------------------------------------ */

export function pageHeader({ title, description, actions }) {
  return h("header", { class: "page-header" },
    h("div", null, h("h1", { text: title }), description && h("p", { text: description })),
    actions && h("div", { class: "form-actions" }, actions));
}

export function card({ title, description, actions, children, flush, className }) {
  return h("section", { class: ["card", className] },
    (title || actions) && h("header", { class: "card-header" },
      h("div", null, title && h("h2", { text: title }), description && h("p", { text: description })),
      actions && h("div", { class: "form-actions" }, actions)),
    h("div", { class: ["card-body", flush && "flush"] }, children));
}

export function stat({ label, value, hint, icon: glyph }) {
  return h("div", { class: "stat" },
    h("span", { class: "stat-label" }, glyph && icon(glyph, 14), label),
    h("span", { class: "stat-value", text: value }),
    hint && h("span", { class: "stat-hint", text: hint }));
}

export function empty({ icon: glyph = "layers", title, text, action }) {
  return h("div", { class: "empty" }, icon(glyph, 22), title && h("strong", { text: title }), text && h("span", { text }), action);
}

export function list(items, render, emptyNode) {
  if (!items.length) return emptyNode ?? empty({ title: "Nothing here yet" });
  return h("div", { class: "list" }, items.map(render));
}

export function row({ title, meta, actions, onClick, selected, label }) {
  const el = h("div", { class: ["row", onClick && "interactive", selected && "selected"] },
    h("div", { class: "row-main" },
      h("div", { class: "row-title" }, title),
      meta && meta.filter((m) => m !== null && m !== undefined && m !== "").length > 0 &&
        h("div", { class: "row-meta" }, meta.filter((m) => m !== null && m !== undefined && m !== ""))),
    actions && h("div", { class: "row-actions" }, actions));
  if (onClick) {
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    if (label) el.setAttribute("aria-label", label);
    el.addEventListener("click", (event) => { if (!event.target.closest("button, a")) onClick(event); });
    el.addEventListener("keydown", (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === el) { event.preventDefault(); onClick(event); }
    });
  }
  return el;
}

export function kv(entries) {
  const rows = entries.filter(([, value]) => value !== null && value !== undefined && value !== "");
  return h("dl", { class: "kv" }, rows.flatMap(([key, value]) => [h("dt", { text: key }), h("dd", null, value)]));
}

export function code(text, { terminal = false, live = false } = {}) {
  return h("pre", { class: ["code", terminal && "terminal"], "aria-live": live ? "polite" : undefined, text: text ?? "" });
}

export function skeleton(lines = 3) {
  return h("div", { class: "card-body", "aria-busy": "true", "aria-label": "Loading" },
    Array.from({ length: lines }, (_, i) => h("div", { class: "skeleton", style: { width: `${88 - i * 14}%`, marginTop: i ? "12px" : "0" } })));
}

/* Data display ------------------------------------------------------------ */

const TONES = [
  ["danger", /fail|block|revok|error|reject|denied|unreach|unavail|disput|quarant/],
  ["ok", /succe|verified|complete|active|healthy|approv|enabled|online|deliver|live|resolved/],
  ["warn", /queue|pending|pause|review|retry|propos|open|running|started|progress|replan|deadline/],
];

export function toneOf(status) {
  const text = String(status ?? "").toLowerCase();
  return TONES.find(([, pattern]) => pattern.test(text))?.[0] ?? "";
}

export function badge(text, tone = toneOf(text)) {
  return h("span", { class: ["badge", tone, !tone && "plain"] }, humanize(text));
}

/** A relative time with the exact instant on hover. */
export function time(value) {
  if (!value) return null;
  return h("time", { datetime: new Date(value).toISOString(), title: fullDateTime(value) }, relative(value));
}

export function when(value) {
  if (!value) return null;
  return h("time", { datetime: new Date(value).toISOString(), title: fullDateTime(value) }, dateTime(value));
}

export function copyButton(text, label = "Copy") {
  return button({ label, icon: "copy", size: "sm", onClick: async () => {
    await navigator.clipboard.writeText(text);
    toast("Copied to clipboard", "ok");
  } });
}

/* Dialogs ----------------------------------------------------------------- */

export function modal({ title, description, body, actions, onClose }) {
  const dialog = h("dialog", { class: "modal", "aria-label": title });
  const close = () => {
    if (!dialog.isConnected) return;
    dialog.close();
  };
  dialog.addEventListener("close", () => { dialog.remove(); onClose?.(); });
  dialog.append(
    h("header", { class: "modal-header" },
      h("div", null, h("h2", { text: title }), description && h("p", { text: description })),
      h("button", { class: "btn btn-ghost btn-icon btn-sm", type: "button", "aria-label": "Close", onClick: close }, icon("x", 14))),
    h("div", { class: "modal-body" }, body),
    actions && h("footer", { class: "modal-footer" }, actions));
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, close };
}

/** Accessible replacement for window.confirm. Resolves true when confirmed. */
export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    let confirmed = false;
    const { close } = modal({
      title, body: h("p", { class: "muted", text: message }),
      onClose: () => resolve(confirmed),
      actions: [
        h("button", { class: "btn", type: "button", onClick: () => close() }, "Cancel"),
        h("button", { class: ["btn", danger ? "btn-danger" : "btn-primary"], type: "button", autofocus: true, onClick: () => { confirmed = true; close(); } }, confirmLabel),
      ],
    });
  });
}

/** A modal holding a form; closes when the submit handler succeeds. */
export function formDialog({ title, description, children, submitLabel, submitIcon, onSubmit }) {
  let close = () => {};
  const body = form({
    submitLabel, submitIcon, children,
    secondary: h("button", { class: "btn", type: "button", onClick: () => close() }, "Cancel"),
    onSubmit: async (values, el) => { await onSubmit(values, el); close(); },
  });
  ({ close } = modal({ title, description, body }));
  body.querySelector("input, textarea, select")?.focus();
  return close;
}

/* Async sections ----------------------------------------------------------- */

/**
 * A section that loads its data, shows a skeleton meanwhile and an inline
 * retry on failure. `render(data, reload)` returns the content. Results that
 * arrive after the view closed, or after a newer reload, are dropped.
 */
export function loadable(ctx, load, render, { lines = 3 } = {}) {
  const el = h("div", { class: "loadable" });
  let generation = 0;
  async function reload({ quiet = false } = {}) {
    const mine = ++generation;
    if (!quiet || !el.childElementCount) el.replaceChildren(skeleton(lines));
    try {
      const data = await load();
      if (ctx.signal.aborted || mine !== generation) return;
      el.replaceChildren(...[render(data, reload)].flat().filter(Boolean));
    } catch (error) {
      if (ctx.signal.aborted || isAbort(error) || mine !== generation) return;
      el.replaceChildren(h("div", { class: "card-body" }, h("div", { class: "alert danger", role: "alert" },
        icon("alert", 16), h("p", { text: error?.message ?? String(error) }),
        button({ label: "Retry", size: "sm", onClick: () => reload() }))));
    }
  }
  reload();
  return { el, reload };
}

/** Re-run `reload` (debounced) when live events match `predicate`. */
export function liveRefresh(ctx, predicate, reload, delay = 400) {
  let timer = null;
  ctx.onDispose(ctx.live.subscribe((batch) => {
    if (!batch.some(predicate)) return;
    clearTimeout(timer);
    timer = setTimeout(() => reload({ quiet: true }), delay);
  }));
  ctx.onDispose(() => clearTimeout(timer));
}
