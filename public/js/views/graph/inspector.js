/**
 * The inspector: "What changed" up to the scrub point, and the selected
 * fact's detail (status at t, provenance, version history, connections).
 */
import { h, mount, setStyle } from "../../core/dom.js";
import { dateTime, decimal, humanize, relative } from "../../core/format.js";
import { badge, button, empty, kv, segmented } from "../../ui/components.js";
import { icon } from "../../ui/icons.js";
import { EVENT_LABEL, chainOf, clusterOf, describeEvent, startOf, statusOf } from "./model.js";

const GLYPH = { added: "+", superseded: "↻", closed: "×", contradiction: "!" };
const FEED_LIMIT = 60;
const LINK_LIMIT = 40;

export function createInspector(handlers) {
  let tab = "changes";
  let signature = "";
  let last = null;
  const tabs = segmented({
    label: "Inspector",
    value: tab,
    options: [{ value: "changes", label: "What changed" }, { value: "details", label: "Details" }],
    onChange: (value) => { tab = value; signature = ""; if (last) render(last); },
  });
  const body = h("div", { class: "kg-inspector-body" });
  const el = h("aside", { class: "kg-inspector", "aria-label": "Graph inspector" },
    h("header", { class: "kg-inspector-head" }, tabs,
      h("button", { class: "btn btn-ghost btn-icon btn-sm", type: "button", "aria-label": "Close inspector", onClick: handlers.onClose }, icon("x", 14))),
    body);

  function render(input) {
    last = input;
    const next = tab === "changes" ? changesSignature(input) : detailSignature(input);
    if (next === signature) return;
    signature = next;
    const scroll = body.scrollTop;
    mount(body, tab === "changes" ? changes(input, handlers) : details(input, handlers));
    if (next.startsWith(`${tab}|${input.selectedId}`)) body.scrollTop = scroll;
  }

  return {
    el,
    update: render,
    show(next) {
      if (tab === next) return;
      tab = next;
      tabs.setValue(next);
      signature = "";
      if (last) render(last);
    },
    get tab() { return tab; },
  };
}

/* What changed ------------------------------------------------------------ */

function factCounts({ prepared, snap }) {
  let valid = 0;
  let superseded = 0;
  for (const node of prepared.graph.nodes) {
    if (!node.memory) continue;
    const s = snap.state.get(node.id);
    if (s === "live") valid += 1;
    else if (s === "past") superseded += 1;
  }
  return { valid, superseded, conflicts: snap.counts.contradictions };
}

function visibleEvents({ events, t }) {
  const shown = [];
  for (const e of events) {
    if (e.at > t) continue;
    shown.push(e);
    if (shown.length >= FEED_LIMIT) break;
  }
  return shown;
}

function changesSignature(input) {
  const shown = visibleEvents(input);
  const c = factCounts(input);
  return `changes|${input.selectedId}|${shown.length}|${shown[0]?.at}|${shown.at(-1)?.at}|${c.valid}|${c.superseded}|${c.conflicts}|${input.events.length}`;
}

function changes(input, handlers) {
  const counts = factCounts(input);
  const shown = visibleEvents(input);
  const tile = (value, label, tone) => h("div", { class: ["kg-tile", tone] }, h("strong", { text: value.toLocaleString() }), h("span", { text: label }));
  return [
    h("section", { class: "kg-section" },
      h("div", { class: "kg-tiles" },
        tile(counts.valid, "Valid facts"),
        tile(counts.superseded, "Superseded"),
        tile(counts.conflicts, "Conflicts", counts.conflicts ? "danger" : null))),
    h("section", { class: "kg-section", "aria-label": "Changes" },
      h("h3", { text: input.following ? "Latest changes" : `Changes up to ${dateTime(input.t)}` }),
      shown.length
        ? h("div", { class: "kg-feed" }, shown.map((event) => {
            const { title, relation } = describeEvent(event, input.prepared.byId);
            return h("button", {
              type: "button", "aria-current": String(event.nodeId === input.selectedId),
              onClick: () => handlers.onEvent(event),
            },
            h("span", { class: ["glyph", event.kind], "aria-hidden": "true", text: GLYPH[event.kind] }),
            h("span", { class: "title", text: title }),
            relation && h("span", { class: "relation", text: relation }),
            h("span", { class: "meta" }, `${EVENT_LABEL[event.kind]} · ${relative(event.at)}`, event.detail ? ` · ${event.detail}` : ""));
          }))
        : empty({ icon: "history", title: "No changes yet", text: "Nothing was recorded before this point in time." })),
  ];
}

/* Details ----------------------------------------------------------------- */

function linksOf({ snap }, id) {
  return snap.links.filter((l) => l.from === id || l.to === id);
}

function detailSignature(input) {
  const id = input.selectedId;
  if (!id) return "details|none";
  return `details|${id}|${input.snap.state.get(id)}|${linksOf(input, id).length}|${input.pinned(id)}|${input.axis}|${input.prepared.graph.nodes.length}`;
}

function details(input, handlers) {
  const { prepared, snap, axis } = input;
  const node = input.selectedId ? prepared.byId.get(input.selectedId) : null;
  if (!node) {
    return h("section", { class: "kg-section" },
      empty({ icon: "graph", title: "Nothing selected", text: "Select a node on the graph, move between nodes with the arrow keys, or open a change." }));
  }
  const state = snap.state.get(node.id);
  const status = statusOf(node, state);
  const m = node.memory;
  const cluster = clusterOf(node.type);
  const swatch = h("i");
  setStyle(swatch, { background: `var(--entity-${cluster})` });
  const chain = m ? chainOf(prepared.graph, node.id) : [];

  const head = h("section", { class: "kg-section kg-detail-head" },
    h("div", { class: "type" }, swatch, node.type, chain.length > 1 ? ` · version ${node.version} of ${chain.length}` : "",
      h("span", { class: "spacer" }), badge(status.label, status.tone)),
    h("p", { text: node.title }),
    m?.clipped && h("small", { class: "faint", text: "Shortened here; the Memory view holds the full text." }),
    m && h("div", { class: "badges" },
      badge(m.epistemic, m.epistemic === "instruction" || m.epistemic === "verified_fact" ? "accent" : ""),
      badge(`${m.originTrust} origin`, ""),
      m.derivation !== "original" && badge(m.derivation, ""),
      m.archived && badge("archived", "warn"),
      m.quarantined && badge("quarantined", "danger"),
      m.dispute && m.dispute !== "none" && badge(m.dispute, "danger")),
    node.changeReason && h("div", { class: "kg-reason" }, node.changeReason, node.changedBy ? h("span", { class: "faint", text: ` — ${node.changedBy}` }) : null));

  const rows = [
    ["Valid", `${dateTime(node.validFrom)} → ${node.validTo ? dateTime(node.validTo) : "now"}`],
    ["Recorded", dateTime(node.recordedAt)],
    ["Retracted", node.recordedTo ? dateTime(node.recordedTo) : null],
  ];
  if (m) {
    const r = m.relation;
    rows.push(
      ["Relation", r ? `${r.subject} — ${r.predicate} → ${r.object}` : null],
      ["Source", m.source],
      ["Kind", humanize(m.kind)],
      ["Scope", humanize(node.scope)],
      ["Project", m.projectKey],
      ["Fact key", m.factKey],
      ["Confidence", m.confidence === null ? null : decimal(m.confidence)],
      ["Importance", m.importance === null ? null : decimal(m.importance)],
      ["Strength", m.strength === null ? null : decimal(m.strength)],
    );
  } else if (node.summary) {
    rows.push(["Role", node.summary]);
  }

  const sections = [head, h("section", { class: "kg-section" }, kv(rows))];

  if (chain.length > 1) {
    sections.push(h("section", { class: "kg-section" },
      h("h3", { text: "Version history" }),
      h("div", { class: "kg-versions" }, chain.map((v) => h("button", {
        type: "button", class: snap.state.get(v.id) === "live" ? "live" : null, "aria-current": String(v.id === node.id),
        onClick: () => handlers.onSelect(v.id, { reveal: true }),
      },
      h("span", { class: "dot", "aria-hidden": "true" }),
      h("span", { class: "title", text: v.title }),
      h("span", { class: "meta" },
        `v${v.version} · valid ${dateTime(v.validFrom)}${v.validTo ? ` → ${dateTime(v.validTo)}` : ""}`,
        v.recordedTo ? ` · retracted ${dateTime(v.recordedTo)}` : ` · recorded ${dateTime(v.recordedAt)}`))))));
  }

  const links = linksOf(input, node.id);
  sections.push(h("section", { class: "kg-section" },
    h("h3", { text: `Connections at this point (${links.length})` }),
    links.length
      ? h("div", { class: "kg-links" }, links.slice(0, LINK_LIMIT).map((link) => {
          const otherId = link.from === node.id ? link.to : link.from;
          const other = prepared.byId.get(otherId);
          const dot = h("i");
          setStyle(dot, { background: `var(--entity-${clusterOf(other.type)})` });
          return h("button", { type: "button", onClick: () => handlers.onSelect(otherId), title: other.title },
            dot,
            h("span", { class: "rel", text: `${link.from === node.id ? "→" : "←"} ${link.type.replace(/_/g, " ")}` }),
            h("span", { class: "name", text: other.title }),
            !link.live && h("span", { class: "faint", text: "history" }));
        }), links.length > LINK_LIMIT && h("small", { class: "faint", text: `and ${links.length - LINK_LIMIT} more` }))
      : h("p", { class: "faint", text: "No connections hold at this point." })));

  sections.push(h("section", { class: "kg-section" },
    h("div", { class: "kg-actions" },
      button({ label: axis === "valid" ? "Jump to valid from" : "Jump to recorded", icon: "clock", size: "sm", onClick: () => handlers.onJump(startOf(node, axis)) }),
      button({ label: "Center", icon: "crosshair", size: "sm", onClick: () => handlers.onCenter(node.id) }),
      input.pinned(node.id) && button({ label: "Release", icon: "pin", size: "sm", onClick: () => handlers.onRelease(node.id) }),
      m && !node.recordedTo && input.canCorrect && button({ label: "Correct", icon: "edit", size: "sm", onClick: () => handlers.onCorrect(node) }))));
  return sections;
}
