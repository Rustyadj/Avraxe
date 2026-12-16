/**
 * The signed-in console: sidebar, top bar, command palette and the view
 * frame. Each view mounts with a context (API, identity, selected agent, an
 * AbortSignal and a disposer list), and is torn down on navigation or agent
 * switch, so no request or timer outlives the screen that started it.
 */
import { h, listen, mount } from "../core/dom.js";
import { humanize, initials, truncate } from "../core/format.js";
import { navigate, onRoute, parseHash } from "../core/router.js";
import { cycleTheme, themePreference } from "../core/theme.js";
import { GROUPS, ROUTES, routeById } from "../views/index.js";
import { observeDialog } from "../views/memory-actions.js";
import { button, empty, toast } from "./components.js";
import { icon } from "./icons.js";
import { createPalette } from "./palette.js";

const AGENT_KEY = "avraxe.agent";
const THEME_ICON = { system: "system", light: "sun", dark: "moon" };
const LIVE_LABEL = {
  idle: "Connecting", live: "Live", paused: "Paused", reconnecting: "Reconnecting", unavailable: "Live off",
};

const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key, value) => { try { localStorage.setItem(key, value); } catch { /* storage disabled */ } };

export function createShell({ api, live, identity, roster: initialRoster, onSignOut }) {
  const owner = identity.role === "owner" && !identity.agentId;
  const canWrite = identity.role !== "viewer";
  let roster = initialRoster;
  let agent = pickAgent(stored(AGENT_KEY));
  let current = null;
  let generation = 0;
  let objectivesCache = null;

  function pickAgent(preferred) {
    return roster.find((a) => a.id === preferred) ?? roster.find((a) => a.id === identity.agentId) ?? roster[0] ?? null;
  }
  const visibleRoutes = () => ROUTES.filter((r) => owner || !r.ownerOnly);
  const defaultRoute = () => (roster.length ? "overview" : "agents");

  /* Layout ---------------------------------------------------------------- */

  const viewEl = h("main", { class: "view", id: "view", tabindex: -1 });
  const crumbs = h("div", { class: "crumbs" });
  const navEl = h("nav", { class: "nav", "aria-label": "Main" });
  const switcher = h("div", { class: "agent-switcher" });
  const liveDot = h("span", { class: "dot", "aria-hidden": "true" });
  const liveText = h("span");
  const liveEl = h("span", { class: "live", role: "status" }, liveDot, liveText);
  const themeButton = h("button", { class: "btn btn-ghost btn-icon btn-sm", type: "button", onClick: () => { cycleTheme(); renderTheme(); } });
  const menuButton = h("button", {
    class: "btn btn-ghost btn-icon menu-toggle", type: "button", "aria-label": "Open navigation",
    onClick: () => { app.dataset.nav = app.dataset.nav === "open" ? "closed" : "open"; },
  }, icon("menu", 18));

  const sidebar = h("aside", { class: "sidebar", "aria-label": "Console" },
    h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "A"), h("span", { class: "brand-name" }, "Avraxe", h("small", null, "OS"))),
    switcher,
    navEl,
    h("div", { class: "sidebar-footer" },
      h("div", { class: "identity" },
        h("span", { class: "avatar", "aria-hidden": "true" }, initials(identity.name)),
        h("span", { class: "who" }, h("strong", { class: "truncate", text: identity.name }),
          h("span", { text: identity.agentId ? `${humanize(identity.role)} · agent-bound` : humanize(identity.role) })),
        themeButton,
        button({ label: "Sign out", icon: "logout", iconOnly: true, variant: "ghost", size: "sm", onClick: () => onSignOut() }))));

  const app = h("div", { class: "app", dataset: { nav: "closed" } },
    sidebar,
    h("div", { class: "main" },
      h("header", { class: "topbar" },
        menuButton, crumbs, h("span", { class: "spacer" }), liveEl,
        h("button", { class: "search-trigger", type: "button", onClick: () => palette.open() },
          icon("search", 14), h("span", null, "Search or jump to…"), h("kbd", null, navigator.platform?.startsWith("Mac") ? "⌘K" : "Ctrl K"))),
      viewEl));

  function renderTheme() {
    const preference = themePreference();
    mount(themeButton, icon(THEME_ICON[preference], 15));
    themeButton.setAttribute("aria-label", `Theme: ${preference}. Change theme`);
    themeButton.title = `Theme: ${humanize(preference)}`;
  }

  function renderNav(activeId) {
    const routes = visibleRoutes();
    mount(navEl, GROUPS.map((group) => {
      const items = routes.filter((r) => r.group === group);
      return items.length > 0 && h("div", { class: "nav-group" },
        h("p", { text: group }),
        items.map((r) => h("a", { href: `#/${r.id}`, "aria-current": r.id === activeId ? "page" : undefined },
          icon(r.icon, 16), r.title, r.tag && h("span", { class: "tag", text: r.tag }))));
    }));
  }

  function renderSwitcher() {
    if (!roster.length) {
      mount(switcher, owner && button({ label: "Create an agent", icon: "plus", onClick: () => navigate("agents") }));
      return;
    }
    let menu = null;
    const close = () => { menu?.remove(); menu = null; trigger.setAttribute("aria-expanded", "false"); };
    const trigger = h("button", {
      type: "button", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": `Agent: ${agent.name}. Switch agent`,
      onClick: () => {
        if (menu) { close(); return; }
        menu = h("div", { class: "menu", role: "menu" },
          roster.map((a) => h("button", {
            type: "button", role: "menuitemradio", "aria-checked": String(a.id === agent.id), "aria-current": String(a.id === agent.id),
            onClick: () => { close(); selectAgent(a.id); },
          }, h("span", { class: "avatar", "aria-hidden": "true" }, initials(a.name)), h("span", { class: "truncate", text: a.name }))),
          owner && [h("hr"), h("button", { type: "button", role: "menuitem", onClick: () => { close(); navigate("agents"); } }, icon("plus", 14), "New agent")]);
        switcher.append(menu);
        trigger.setAttribute("aria-expanded", "true");
        menu.querySelector("button")?.focus();
      },
    },
    h("span", { class: "avatar", "aria-hidden": "true" }, initials(agent.name)),
    h("span", { class: "who" }, h("strong", { class: "truncate", text: agent.name }), h("span", { class: "truncate", text: agent.role })),
    icon("chevronsUpDown", 14));
    switcher.onkeydown = (event) => { if (event.key === "Escape" && menu) { close(); trigger.focus(); } };
    switcher.onfocusout = (event) => { if (menu && !switcher.contains(event.relatedTarget)) close(); };
    mount(switcher, trigger);
  }

  function renderCrumbs(route) {
    mount(crumbs,
      agent && route?.needsAgent && [h("span", { class: "agent-crumb truncate", text: agent.name }), h("span", { class: "sep", "aria-hidden": "true" }, "/")],
      h("h1", { text: route?.title ?? "Avraxe" }));
    document.title = route ? `${route.title} · Avraxe OS` : "Avraxe OS";
  }

  /* Views ----------------------------------------------------------------- */

  function dispose() {
    if (!current) return;
    current.controller.abort();
    for (const fn of current.disposers.splice(0)) { try { fn(); } catch { /* a failing cleanup must not block the next view */ } }
    current = null;
  }

  async function show({ id, params }) {
    const route = routeById(id);
    if (!route || (route.ownerOnly && !owner)) {
      navigate(defaultRoute(), undefined, { replace: true });
      return;
    }
    dispose();
    const mine = ++generation;
    const controller = new AbortController();
    const disposers = [];
    current = { controller, disposers, route };
    const fromNav = navEl.contains(document.activeElement);
    app.dataset.nav = "closed";
    renderNav(route.id);
    renderCrumbs(route);
    viewEl.classList.toggle("full", !!route.full);

    if (route.needsAgent && !agent) {
      mount(viewEl, h("div", { class: "page" }, h("section", { class: "card" }, empty({
        icon: "users", title: "No agent yet",
        text: owner ? "Create an agent to start building its knowledge." : "No agent is provisioned for this account.",
        action: owner && button({ label: "Create an agent", icon: "plus", variant: "primary", onClick: () => navigate("agents") }),
      }))));
      return;
    }
    mount(viewEl);
    try {
      const module = await route.load();
      if (mine !== generation) return;
      const ctx = {
        api, live, identity, owner, canWrite, agent, roster, params,
        signal: controller.signal,
        onDispose: (fn) => disposers.push(fn),
        navigate, refreshRoster, selectAgent, toast,
      };
      mount(viewEl, module.default(ctx));
      if (fromNav) viewEl.focus({ preventScroll: true });
    } catch (error) {
      if (mine !== generation) return;
      mount(viewEl, h("div", { class: "page" }, h("section", { class: "card" },
        empty({ icon: "alert", title: "This view could not open", text: error?.message ?? String(error) }))));
    }
  }

  const rerender = () => show(parseHash());

  async function refreshRoster() {
    roster = await api.get("agents");
    agent = pickAgent(agent?.id);
    renderSwitcher();
    return roster;
  }

  function selectAgent(id, { route } = {}) {
    agent = pickAgent(id);
    if (agent) store(AGENT_KEY, agent.id);
    renderSwitcher();
    if (route && route !== parseHash().id) navigate(route);
    else rerender();
  }

  /* Palette --------------------------------------------------------------- */

  async function objectives(signal) {
    if (objectivesCache && objectivesCache.at > Date.now() - 30_000) return objectivesCache.rows;
    const rows = await api.get("objectives?history=1", { signal });
    objectivesCache = { at: Date.now(), rows };
    return rows;
  }

  const palette = createPalette({
    commands: () => [
      ...visibleRoutes().map((r) => ({ group: "Go to", label: r.title, icon: r.icon, keywords: r.group, run: () => navigate(r.id) })),
      ...roster.filter((a) => a.id !== agent?.id).map((a) => ({
        group: "Switch agent", label: a.name, hint: a.role, icon: "users", keywords: "agent switch", run: () => selectAgent(a.id),
      })),
      ...(agent && canWrite ? [{ group: "Actions", label: "Record an observation", icon: "plus", keywords: "memory remember fact", run: () => observeDialog({ api, agent }) }] : []),
      ...(owner ? [{ group: "Actions", label: "Create an agent", icon: "plus", keywords: "new", run: () => navigate("agents") }] : []),
      { group: "Actions", label: "Change theme", icon: "sun", keywords: "dark light appearance", run: () => { const t = cycleTheme(); renderTheme(); toast(`Theme: ${humanize(t)}`); } },
      { group: "Actions", label: "Sign out", icon: "logout", keywords: "log out", run: () => onSignOut() },
    ],
    search: async (query, signal) => {
      const phrase = query.toLowerCase();
      const [rows, recalled] = await Promise.all([
        objectives(signal).catch(() => []),
        agent ? api.post(`agents/${agent.id}/recall`, { query }, { signal }).catch(() => ({ results: [] })) : { results: [] },
      ]);
      return [
        ...recalled.results.slice(0, 8).map(({ memory, score }) => ({
          group: "Memory", label: truncate(memory.content, 90), hint: `${memory.source} · ${score.toFixed(2)}`, icon: "graph",
          run: () => navigate("graph", { focus: memory.id }),
        })),
        ...rows.filter((r) => r.goal.toLowerCase().includes(phrase)).slice(0, 6).map((r) => ({
          group: "Objectives", label: truncate(r.goal, 90), hint: humanize(r.stage), icon: "target",
          run: () => navigate("objectives", { id: r.id }),
        })),
      ];
    },
  });

  /* Wiring ---------------------------------------------------------------- */

  const cleanups = [
    onRoute(show),
    live.onState((state) => {
      liveEl.dataset.state = state === "unavailable" ? "polling" : state;
      liveText.textContent = LIVE_LABEL[state] ?? humanize(state);
      liveEl.title = state === "unavailable"
        ? "This token cannot read the tenant event stream; views refresh on a timer instead."
        : "Changes stream in from the event outbox";
    }),
    listen(viewEl, "click", () => { app.dataset.nav = "closed"; }),
    listen(window, "keydown", (event) => { if (event.key === "Escape") app.dataset.nav = "closed"; }),
  ];

  renderTheme();
  renderSwitcher();
  if (!parseHash().id) navigate(defaultRoute(), undefined, { replace: true });
  else rerender();

  return {
    el: app,
    destroy() {
      generation += 1;
      dispose();
      palette.destroy();
      for (const fn of cleanups) fn();
    },
  };
}
