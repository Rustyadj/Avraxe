/**
 * The command palette (⌘K / Ctrl+K): navigation, agent switching, actions,
 * and search across objectives and the selected agent's memory.
 */
import { h, mount } from "../core/dom.js";
import { icon } from "./icons.js";

const SEARCH_DELAY = 180;

/**
 * commands(): [{ group, label, hint, icon, keywords, run }]
 * search(query, signal): Promise<same shape>
 */
export function createPalette({ commands, search }) {
  let dialog = null;

  function open(initial = "") {
    if (dialog) return;
    let items = [];
    let active = 0;
    let timer = null;
    let controller = null;
    const listId = "palette-list";
    const field = h("input", {
      type: "text", placeholder: "Search memory, objectives, pages and actions…", "aria-label": "Command",
      role: "combobox", "aria-expanded": "true", "aria-controls": listId, autocomplete: "off", spellcheck: "false", value: initial,
    });
    const list = h("div", { class: "palette-list", id: listId, role: "listbox" });
    dialog = h("dialog", { class: "palette", "aria-label": "Command palette" },
      h("div", { class: "palette-input" }, icon("search", 18), field, h("kbd", null, "Esc")),
      list,
      h("div", { class: "palette-foot" },
        h("span", null, h("kbd", null, "↑"), " ", h("kbd", null, "↓"), " to move"),
        h("span", null, h("kbd", null, "↵"), " to open")));

    const render = () => {
      const groups = new Map();
      for (const [index, item] of items.entries()) {
        (groups.get(item.group) ?? groups.set(item.group, []).get(item.group)).push([index, item]);
      }
      mount(list, items.length === 0
        ? h("p", { text: field.value.trim() ? "No matches" : "Type to search" })
        : [...groups].map(([group, entries]) => [
            h("p", { text: group }),
            entries.map(([index, item]) => h("button", {
              class: "palette-item", type: "button", role: "option", id: `palette-${index}`,
              "aria-selected": String(index === active), tabindex: -1,
              onMousemove: () => { if (active !== index) { active = index; render(); } },
              onClick: () => choose(index),
            }, icon(item.icon ?? "chevronRight", 16), h("span", { class: "label", text: item.label }), item.hint && h("span", { class: "hint", text: item.hint }))),
          ]));
      field.setAttribute("aria-activedescendant", items.length ? `palette-${active}` : "");
      list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    };

    const matching = (query) => {
      const q = query.trim().toLowerCase();
      const all = commands();
      if (!q) return all.filter((c) => !c.searchOnly);
      return all.filter((c) => `${c.label} ${c.keywords ?? ""} ${c.group}`.toLowerCase().includes(q));
    };

    const update = () => {
      const query = field.value;
      items = matching(query);
      active = 0;
      render();
      clearTimeout(timer);
      controller?.abort();
      if (query.trim().length < 2) return;
      timer = setTimeout(async () => {
        controller = new AbortController();
        try {
          const found = await search(query.trim(), controller.signal);
          if (field.value !== query) return;
          items = [...matching(query), ...found];
          render();
        } catch { /* search is best-effort; commands still work */ }
      }, SEARCH_DELAY);
    };

    const choose = (index) => {
      const item = items[index];
      if (!item) return;
      close();
      item.run();
    };

    const close = () => dialog?.close();

    field.addEventListener("input", update);
    field.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") { event.preventDefault(); active = Math.min(items.length - 1, active + 1); render(); }
      else if (event.key === "ArrowUp") { event.preventDefault(); active = Math.max(0, active - 1); render(); }
      else if (event.key === "Enter") { event.preventDefault(); choose(active); }
    });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
    dialog.addEventListener("close", () => {
      clearTimeout(timer);
      controller?.abort();
      dialog.remove();
      dialog = null;
    });
    document.body.append(dialog);
    dialog.showModal();
    field.focus();
    update();
  }

  const onKey = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (dialog) dialog.close(); else open();
    }
  };
  window.addEventListener("keydown", onKey);

  return { open, destroy: () => { window.removeEventListener("keydown", onKey); dialog?.close(); } };
}
