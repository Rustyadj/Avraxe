/**
 * The timeline dock, after Sentinel's: replay, a 1000-step scrubber over the
 * window, the density of change underneath, owner instructions as markers,
 * and "Now", which follows live updates.
 */
import { h, mount, setStyle } from "../../core/dom.js";
import { date, dateTime, relative } from "../../core/format.js";
import { icon } from "../../ui/icons.js";
import { TIME_WINDOWS } from "./model.js";

export const STEPS = 1000;
export const REPLAY_MS = 14_000;
const BUCKETS = 64;

export function createDock({ onScrub, onTogglePlay, onNow, onWindow, onMarker }) {
  const playIcon = h("span");
  const play = h("button", { class: "btn btn-icon", type: "button", "aria-label": "Replay history", onClick: onTogglePlay }, playIcon);
  const timeStrong = h("strong");
  const timeHint = h("span");
  const now = h("button", { class: "btn btn-sm", type: "button", onClick: onNow }, icon("clock", 14), "Now");
  const windows = TIME_WINDOWS.filter((w) => w.id !== "now").map((w) =>
    h("button", { class: "chip", type: "button", "aria-pressed": "false", onClick: () => onWindow(w.id) }, w.label));
  const bars = h("div", { class: "kg-hist", "aria-hidden": "true" });
  const markers = h("div", { class: "kg-markers" });
  const scrub = h("input", {
    class: "kg-scrub", type: "range", min: 0, max: STEPS, step: 1, value: STEPS, "aria-label": "Point in time",
    onInput: () => onScrub(Number(scrub.value) / STEPS),
  });
  const axisFrom = h("span");
  const axisTo = h("span");

  const el = h("footer", { class: "kg-dock" },
    h("div", { class: "kg-dock-controls" },
      play,
      h("div", { class: "kg-time", "aria-live": "off" }, timeStrong, timeHint),
      h("div", { class: "spacer" }),
      h("div", { class: "chips", role: "group", "aria-label": "Time window" }, windows),
      now),
    h("div", { class: "kg-track" }, bars, markers, scrub),
    h("div", { class: "kg-axis" }, axisFrom, axisTo));

  let lastBars = "";
  let lastMarkers = "";
  let lastPlaying = null;

  return {
    el,
    /**
     * range {from,to} ms; t ms; counts per bucket via `density(buckets)`;
     * markers [{at, id, title, tone}].
     */
    update({ range, t, playing, following, windowId, density, markerList }) {
      const span = Math.max(1, range.to - range.from);
      const fraction = Math.min(1, Math.max(0, (t - range.from) / span));
      if (document.activeElement !== scrub || playing) scrub.value = String(Math.round(fraction * STEPS));
      scrub.setAttribute("aria-valuetext", following ? `Now, ${dateTime(t)}` : dateTime(t));
      if (playing !== lastPlaying) {
        lastPlaying = playing;
        mount(playIcon, icon(playing ? "pause" : "play", 16));
        play.setAttribute("aria-label", playing ? "Pause replay" : "Replay history");
        play.setAttribute("aria-pressed", String(playing));
      }
      timeStrong.textContent = following ? "Now" : dateTime(t);
      timeHint.textContent = following ? "Following live changes" : relative(t);
      now.disabled = following;
      for (const [i, w] of TIME_WINDOWS.filter((x) => x.id !== "now").entries()) windows[i].setAttribute("aria-pressed", String(w.id === windowId));
      axisFrom.textContent = date(range.from);
      axisTo.textContent = "Now";

      const counts = density(BUCKETS);
      const peak = Math.max(1, ...counts);
      const signature = `${counts.join(",")}|${Math.floor(fraction * BUCKETS)}`;
      if (signature !== lastBars) {
        lastBars = signature;
        mount(bars, counts.map((count, i) => {
          const bar = h("i", { class: [count === 0 && "is-empty", (i + 1) / BUCKETS <= fraction && "is-past"] });
          setStyle(bar, { height: `${count === 0 ? 6 : 12 + (count / peak) * 88}%` });
          return bar;
        }));
      }

      const markerSignature = `${range.from}|${range.to}|${markerList.map((m) => m.id).join(",")}`;
      if (markerSignature !== lastMarkers) {
        lastMarkers = markerSignature;
        mount(markers, markerList
          .filter((m) => m.at >= range.from && m.at <= range.to)
          .map((m) => {
            const marker = h("button", {
              type: "button", class: m.tone, title: `${m.title} · ${dateTime(m.at)}`, "aria-label": `${m.title}, ${dateTime(m.at)}`,
              onClick: () => onMarker(m),
            });
            setStyle(marker, { left: `${((m.at - range.from) / span) * 100}%` });
            return marker;
          }));
      }
    },
    focusScrubber: () => scrub.focus(),
  };
}
