const $ = (id) => document.getElementById(id);
const tabs = [...document.querySelectorAll("[data-tab]")];
let token = "", identity = null, roster = [], agent = null, selectedMemory = null, activeTab = "command", terminal = null;
let selection = 0;
let desktop = null;
const finalTasks = new Set(["succeeded", "failed", "cancelled", "needs_review"]);
const formatTime = (time) => time ? new Date(time).toLocaleString() : "";
const error = (value) => { $("error").textContent = value?.message ?? String(value); };
const owner = () => identity?.role === "owner" && !identity.agentId;
const base = () => {
  if (!agent) throw Error("Select or create an agent first");
  return "agents/" + agent.id + "/";
};
const request = (path, method = "GET", payload, signal) => fetch("/api/" + path, {
  method, signal, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
  body: payload === undefined ? undefined : JSON.stringify(payload),
});
async function api(path, method, payload) {
  const response = await request(path, method, payload);
  const data = await response.json();
  if (!response.ok) throw Error(data.error ?? "The request failed");
  return data;
}
function values(form) {
  const data = Object.fromEntries(new FormData(form));
  for (const field of ["validAt", "knownAt", "validFrom"]) {
    if (data[field]) data[field] = new Date(data[field]).toISOString();
    else delete data[field];
  }
  return data;
}
function bind(id, callback) {
  $(id).addEventListener("submit", async (event) => {
    event.preventDefault();
    $("error").textContent = "";
    const form = event.currentTarget;
    const submit = form.querySelector('button:not([type="button"])');
    if (submit) submit.disabled = true;
    try { await callback(values(form), form); } catch (failure) { error(failure); }
    finally { if (submit) submit.disabled = false; }
  });
}
function item(parent, title, detail, action, callback) {
  const box = document.createElement("div");
  box.className = "item";
  const heading = document.createElement("div");
  heading.textContent = title;
  box.append(heading);
  if (detail) {
    const note = document.createElement("small");
    note.textContent = detail;
    box.append(note);
  }
  if (action && callback) button(box, action, callback);
  parent.append(box);
  return box;
}
function button(parent, title, callback) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = title;
  el.onclick = async () => {
    el.disabled = true;
    try { await callback(); } catch (failure) { error(failure); }
    finally { el.disabled = false; }
  };
  parent.append(el);
}
function list(id, items, draw, empty) {
  const parent = $(id);
  parent.replaceChildren();
  for (const row of items) draw(parent, row);
  if (!items.length) item(parent, empty);
}
function describe(data) { return JSON.stringify(data, null, 2); }

async function refreshRoster() {
  roster = await api("agents");
  const keep = agent?.id ?? roster[0]?.id;
  agent = roster.find((row) => row.id === keep) ?? roster[0] ?? null;
  $("agents").replaceChildren(...roster.map((row) => new Option(row.name, row.id)));
  $("agentSelectLabel").hidden = !roster.length;
  if (agent) $("agents").value = agent.id;
}
async function selectTab(id) {
  closeDesktop();
  activeTab = id;
  const generation = ++selection;
  $("error").textContent = "";
  for (const panel of document.querySelectorAll(".tab")) panel.hidden = panel.id !== id;
  for (const entry of tabs) {
    const current = entry.dataset.tab === id;
    entry.classList.toggle("active", current);
    if (current) entry.setAttribute("aria-current", "page");
    else entry.removeAttribute("aria-current");
  }
  $("title").textContent = tabs.find((entry) => entry.dataset.tab === id)?.textContent ?? "Command center";
  $("role").textContent = agent ? agent.name + " / " + agent.role : "Operating console";
  try { await loaders[id]?.(generation); } catch (failure) { if (generation === selection) error(failure); }
}
for (const link of tabs) link.onclick = () => selectTab(link.dataset.tab);
$("agents").onchange = () => {
  agent = roster.find(({ id }) => id === $("agents").value) ?? null;
  selectedMemory = null;
  for (const id of ["answer", "recallResults", "searchResults", "objectiveEvidence", "taskEvidence", "projectionText", "issuedToken", "terminalOutput"]) $(id).replaceChildren();
  $("correction").hidden = true;
  $("objectiveDetail").hidden = true;
  $("downloadKnowledge").hidden = true;
  terminal?.abort();
  selectTab(activeTab);
};
function disconnect() {
  closeDesktop();
  token = "";
  identity = null;
  roster = [];
  agent = null;
  terminal?.abort();
  selection++;
  $("token").value = "";
  $("login").hidden = false;
  $("session").hidden = true;
  $("navigation").hidden = true;
  $("workspace").hidden = true;
  $("welcome").hidden = false;
  $("agentSelectLabel").hidden = true;
  $("status").classList.remove("connected");
  $("status").textContent = "Disconnected";
  for (const id of ["answer", "issuedToken", "enrollment", "terminalOutput"]) $(id).replaceChildren();
}
$("disconnect").onclick = disconnect;
bind("login", async () => {
  token = $("token").value.trim();
  try {
    identity = await api("me");
    await refreshRoster();
  } catch (failure) { disconnect(); throw failure; }
  $("token").value = "";
  $("status").classList.add("connected");
  $("status").textContent = "Connected";
  $("identity").textContent = identity.name + " · " + identity.role;
  $("login").hidden = $("welcome").hidden = true;
  $("session").hidden = $("navigation").hidden = $("workspace").hidden = false;
  for (const part of document.querySelectorAll("[data-owner]")) part.hidden = !owner();
  for (const id of ["devices", "activity", "settings"]) tabs.find((t) => t.dataset.tab === id).hidden = !owner();
  await selectTab(roster.length ? "command" : "agentPanel");
});
bind("newAgent", async (input, form) => {
  const created = await api("agents", "POST", input);
  await refreshRoster();
  agent = roster.find(({ id }) => id === created.id);
  $("agents").value = created.id;
  form.reset();
  await selectTab("workstations");
});
const agentPath = (suffix) => base() + suffix;
const objectiveHistory = () => api("objectives?history=1");
async function showObjective(id) {
  const view = await api("objectives/" + id);
  $("objectiveDetail").hidden = false;
  list("objectiveEvidence", [view.objective, ...view.recovery.verifiedWork, ...view.steps, ...view.events], (el, row) => {
    if (row.goal) item(el, row.goal, row.stage + (row.evidence_id ? " · acceptance " + row.evidence_id : ""));
    else if (row.evidence_id) item(el, "Verified work", row.verifier + " · " + row.evidence_id);
    else if (row.step_key) item(el, row.step_key, [row.stage, row.failure_code, row.verifier].filter(Boolean).join(" · "));
    else item(el, row.event, formatTime(row.recorded_at) + " · " + describe(row.detail));
  }, "No recorded evidence");
}
const loaders = {
  async command(generation) {
    const [objectives, awareness] = await Promise.all([objectiveHistory(), agent ? api(agentPath("awareness")) : null]);
    if (generation !== selection) return;
    const counts = [roster.length, objectives.filter((row) => !["VERIFIED_COMPLETE", "BLOCKED"].includes(row.stage)).length,
      objectives.filter((row) => row.stage === "VERIFIED_COMPLETE").length];
    $("overview").replaceChildren(...counts.map((count, i) => {
      const tile = document.createElement("div"); tile.className = "stat";
      const metric = document.createElement("strong"); metric.textContent = count;
      const label = document.createElement("span"); label.textContent = ["Agents", "Active in list", "Verified in list"][i];
      tile.append(metric, label); return tile;
    }));
    list("overviewObjectives", objectives.slice(0, 6), (el, row) => item(el, row.goal, row.stage, "Inspect", async () => {
      await selectTab("objectives"); await showObjective(row.id);
    }), "No objectives");
    const state = awareness?.state;
    const focus = state ? [...state.goals.map((v) => ({ detail: v.goal, type: v.status })),
      ...state.blockers.map((v) => ({ detail: v.detail, type: "Blocker" })),
      ...state.pendingActions.map((v) => ({ detail: v.action, type: "Pending action" }))] : [];
    list("awareness", focus, (el, row) => item(el, row.detail, row.type), agent ? "No current commitments or blockers" : "Select an agent");
  },
  agentPanel() {
    list("roster", roster, (el, row) => item(el, row.name, [row.role, row.runtime, row.model, row.enabled ? "Enabled" : "Disabled"].filter(Boolean).join(" · "),
      owner() ? "Configure" : null, async () => { agent = row; $("agents").value = row.id; await selectTab("settings"); }), "No agents provisioned");
  },
  async objectives(generation) {
    const [rows, capabilities] = await Promise.all([objectiveHistory(), api("operations/capabilities")]);
    if (generation !== selection) return;
    list("objectiveRows", rows.filter((row) => !agent || row.planner_id === agent.id), (el, row) =>
      item(el, row.goal, row.stage, "Inspect", () => showObjective(row.id)), "No objectives for this agent");
    $("objectiveForm").elements.capabilities.replaceChildren(...capabilities.map(({ id }) => new Option(id, id)));
    if (agent) $("objectiveForm").elements.plannerMode.value = agent.runtime === "hermes" ? "hermes" : "external";
  },
  async tasks(generation) {
    if (!agent) return;
    const rows = await api(agentPath("tasks"));
    if (generation !== selection) return;
    list("taskRows", rows, (el, row) => {
      const entry = item(el, row.input.message, row.status + " · " + row.runtime, "Inspect", async () => {
        const receipt = await api(row.kind === "operation" ? "operations/" + row.id : "tasks/" + row.id);
        $("taskEvidence").replaceChildren();
        const pre = document.createElement("pre"); pre.textContent = describe(receipt); $("taskEvidence").append(pre);
      });
      if (row.status === "queued" && identity.role !== "viewer") button(entry, "Cancel", async () => {
        await api("tasks/" + row.id + "/cancel", "POST", {}); await loaders.tasks(selection);
      });
    }, "No tasks");
  },
  async chat(generation) {
    if (!agent) return;
    const rows = await api(agentPath("tasks"));
    if (generation !== selection) return;
    list("conversation", rows.filter((row) => row.kind === "chat" && row.input.threadKey === "console").reverse(), (el, row) =>
      item(el, row.input.message, row.output?.answer ?? row.error ?? row.status), "No messages in this conversation");
  },
  async workstations(generation) {
    if (!agent) return;
    const view = await api(agentPath("workstation"));
    if (generation !== selection) return;
    $("desktopPanel").hidden = !owner() || view.workstation?.profile !== "browser";
    $("workstationStatus").replaceChildren();
    item($("workstationStatus"), view.workstation?.workspace ?? (view.configured ? "Workspace pending verification" : "Broker unavailable"),
      view.workstation ? view.workstation.profile + " · verified " + formatTime(view.workstation.verified_at) : "");
  },
  async devices(generation) {
    const rows = await api("devices");
    if (generation !== selection) return;
    list("deviceRows", rows, (el, row) => {
      const card = item(el, row.name, row.status + (row.online ? " · online" : " · offline"), "Audit", async () => {
        const audit = await api("devices/" + row.id + "/audit");
        list("deviceDetail", audit, (node, event) => item(node, event.event, formatTime(event.at)), "No audit events");
      });
      if (row.status === "active" || row.status === "paused") {
        const action = row.status === "active" ? "pause" : "resume";
        button(card, action === "pause" ? "Pause" : "Resume", async () => {
          await api("devices/" + row.id + "/" + action, "POST", {}); await loaders.devices(selection);
        });
        button(card, "Revoke", async () => {
          if (window.confirm("Revoke this device's access?")) { await api("devices/" + row.id + "/revoke", "POST", {}); await loaders.devices(selection); }
        });
      }
    }, "No enrolled devices");
  },
  async cognition(generation) {
    if (!agent) return;
    const [runs, contradictions] = await Promise.all([api(agentPath("cognition/runs")), api(agentPath("memory/contradictions"))]);
    if (generation !== selection) return;
    list("dreamRows", runs, (el, row) => item(el, row.kind + " · " + row.status, formatTime(row.started_at) + " · " + describe(row.stats)), "No reflection runs");
    list("contradictionRows", contradictions, (el, row) => item(el, row.status, describe(row.detail)), "No contradictions recorded");
  },
  async procedures(generation) {
    if (!agent) return;
    const rows = await api(agentPath("procedures"));
    if (generation !== selection) return;
    list("procedureRows", rows, (el, row) => item(el, row.procedure_key + " · version " + row.version, row.status + " · " + row.strategy,
      row.status === "approved" ? "Download revision" : null, async () => {
        const data = await api(agentPath("procedures/" + row.id + "/export"));
        download("procedure.json", describe(data), "application/json");
      }), "No procedures recorded");
  },
  async git(generation) {
    if (!agent) return;
    const rows = await api(agentPath("knowledge/revisions"));
    if (generation !== selection) return;
    list("revisionRows", rows, (el, row) => item(el, row.project + " · " + row.revision, row.paths.join(", ") + " · " + formatTime(row.recorded_at)), "No projections committed yet");
  },
  async communications(generation) {
    $("communicationStatus").replaceChildren();
    if (agent) item($("communicationStatus"), "Preferred channel: " + agent.communications.channel,
      [agent.communications.voice ? "Voice preference: " + agent.communications.voice : null, "Recording disabled"].filter(Boolean).join(" · "));
    if (!agent) return;
    const status = await api(agentPath("communications"));
    if (generation !== selection) return;
    item($("communicationStatus"), status.number ?? "Telnyx number unassigned", "Recording disabled");
    $("sendSms").hidden = !owner() || !status.outboundConfigured;
    list("communicationRows", status.events, (el, row) => item(el, row.kind + " · " + row.state,
      row.direction + " · " + row.peer + " · " + formatTime(row.created_at) + (row.content ? " · " + row.content : "")), "No communication events");
  },
  async activity(generation) {
    const view = await api("events?limit=60");
    if (generation !== selection) return;
    list("eventRows", view, (el, row) => item(el, row.topic, row.aggregate_id + " · " + formatTime(row.created_at)), "No recorded events");
  },
  async health(generation) {
    const checks = await Promise.all(["healthz", "readyz"].map(async (path) => {
      try { const resp = await fetch("/" + path, { cache: "no-store" }); return { path, state: resp.ok ? "Healthy" : "Unavailable · HTTP " + resp.status }; }
      catch { return { path, state: "Unreachable" }; }
    }));
    if (generation === selection) list("healthRows", checks, (el, row) => item(el, row.path, row.state), "");
  },
  async settings(generation) {
    if (!agent || !owner()) return;
    const form = $("agentSettings");
    for (const key of ["name", "role", "personality", "runtime", "model"]) form.elements[key].value = agent[key] ?? "";
    form.elements.enabled.checked = agent.enabled;
    form.elements.channel.value = agent.communications.channel;
    form.elements.voice.value = agent.communications.voice ?? "";
    const rows = await api(agentPath("principals"));
    if (generation !== selection) return;
    list("credentialRows", rows, (el, row) => item(el, row.name, row.role + " · " + (row.credential_active ? "Active" : "Revoked"),
      row.credential_active ? "Revoke" : null, async () => {
        if (window.confirm("Revoke this credential?")) { await api("principals/" + row.id + "/revoke", "POST", {}); await loaders.settings(selection); }
      }), "No agent credentials issued");
  },
  memory() { return agent ? refreshMemory() : undefined; },
};

bind("search", async ({ query }) => {
  const [objectives, recalled] = await Promise.all([objectiveHistory(), agent ? api(agentPath("recall"), "POST", { query }) : { results: [] }]);
  const phrase = query.toLowerCase();
  const selected = objectives.filter((row) => row.goal.toLowerCase().includes(phrase)).map((row) => ({ ...row, type: "Objective" }));
  const matches = recalled.results.map(({ memory }) => ({ goal: memory.content, type: "Memory", stage: memory.source }));
  list("searchResults", [...selected, ...matches], (el, row) => item(el, row.goal, row.type + " · " + row.stage,
    row.id ? "Inspect" : null, async () => { await selectTab("objectives"); await showObjective(row.id); }), "No matching objectives or memories");
});
bind("objectiveForm", async (v, form) => {
  const allowedCapabilities = [...form.elements.capabilities.selectedOptions].map(({ value }) => value);
  const row = await api(agentPath("objectives"), "POST", { goal: v.goal, plannerMode: v.plannerMode, allowedCapabilities,
    idempotencyKey: crypto.randomUUID(), acceptance: { capability: "memory.verify", objective: "Verify the expected record",
      parameters: { content: v.content, ...(v.source ? { source: v.source } : {}) } } });
  await loaders.objectives(selection);
  await showObjective(row.id);
});
bind("chatForm", async ({ message }, form) => {
  const path = base();
  const generation = selection;
  try { await api(path + "threads/console"); } catch {
    await api(path + "threads/console", "POST", { goal: "Continue the console conversation", nextAction: "Respond to the next message", expectedRevision: 0, status: "active" });
  }
  const task = await api(path + "tasks", "POST", { message, threadKey: "console", idempotencyKey: crypto.randomUUID() });
  form.reset();
  let current = task;
  for (let i = 0; i < 120 && generation === selection; i++) {
    $("answer").textContent = current.output?.answer ?? current.error ?? current.status;
    if (finalTasks.has(current.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (generation !== selection) return;
    current = await api("tasks/" + task.id);
  }
  if (generation === selection) await loaders.chat(generation);
});
bind("agentSettings", async (v, form) => {
  agent = await api("agents/" + agent.id, "PATCH", {
    name: v.name, role: v.role, personality: v.personality, runtime: v.runtime, model: v.model || null,
    enabled: form.elements.enabled.checked, communications: { channel: v.channel, voice: v.voice || null, recording: false },
  });
  await refreshRoster();
  await loaders.settings(selection);
});
bind("newCredential", async (input) => {
  const credential = await api("principals", "POST", { ...input, agentId: agent.id });
  $("issuedToken").textContent = credential.token;
  await loaders.settings(selection);
});
bind("enroll", async (input) => {
  const entry = await api("device-enrollments", "POST", { ...input, grants: [] });
  $("enrollment").textContent = entry.code + " · expires " + formatTime(entry.expiresAt);
});
bind("provision", async (input) => {
  closeDesktop();
  await api(agentPath("workstation"), "POST", input);
  await loaders.workstations(selection);
});
$("stopTerminal").onclick = () => terminal?.abort();
bind("terminalForm", async (v) => {
  const controller = new AbortController();
  terminal = controller;
  $("stopTerminal").disabled = false;
  $("terminalOutput").textContent = "";
  try {
    const response = await request(agentPath("workstation/terminal"), "POST", v, controller.signal);
    if (!response.ok) throw Error((await response.json()).error ?? "Terminal could not start");
    let pending = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === "output") $("terminalOutput").textContent += event.data;
        if (event.type === "exit") $("terminalOutput").textContent += "\nExit " + event.exitCode;
        if (event.type === "error") $("terminalOutput").textContent += "\n" + event.error;
      }
    }
  } catch (failure) {
    if (controller.signal.aborted) $("terminalOutput").textContent += "\nCancellation requested";
    else throw failure;
  } finally {
    if (terminal === controller) { terminal = null; $("stopTerminal").disabled = true; }
  }
});
const desktopFrame = $("desktopFrame");
function closeDesktop() {
  desktop?.controller.abort();
  if (desktop?.image) URL.revokeObjectURL(desktop.image);
  desktop = null;
  desktopFrame.removeAttribute("src");
  desktopFrame.hidden = true;
  $("openDesktop").hidden = false;
  $("closeDesktop").hidden = true;
  $("desktopStatus").textContent = "";
}
async function desktopRequest(viewer, input) {
  const response = await request(viewer.path, input ? "POST" : "GET", input, viewer.controller.signal);
  const data = await response.json();
  if (!response.ok) {
    const failure = new Error(data.error ?? "The desktop request failed");
    failure.status = response.status;
    throw failure;
  }
  return data;
}
async function refreshDesktop(viewer) {
  try {
    await viewer.input;
    if (desktop !== viewer) return;
    viewer.refresh = desktopRequest(viewer);
    const { frame, width, height, sessionId } = await viewer.refresh;
    if (desktop !== viewer) return;
    viewer.sessionId = sessionId;
    const bytes = Uint8Array.from(atob(frame), (character) => character.charCodeAt(0));
    const previous = viewer.image;
    viewer.image = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
    desktopFrame.width = width;
    desktopFrame.height = height;
    desktopFrame.src = viewer.image;
    desktopFrame.hidden = false;
    if (previous) URL.revokeObjectURL(previous);
    $("desktopStatus").textContent = "";
  } catch (failure) {
    if (desktop !== viewer) return;
    if (failure.status !== 409) {
      closeDesktop();
      $("desktopStatus").textContent = failure.message;
      return;
    }
  }
  if (desktop === viewer) setTimeout(() => refreshDesktop(viewer), 650);
}
$("openDesktop").onclick = () => {
  desktop = { controller: new AbortController(), path: agentPath("workstation/desktop"), input: Promise.resolve(), queued: 0 };
  $("openDesktop").hidden = true;
  $("closeDesktop").hidden = false;
  $("desktopStatus").textContent = "Opening desktop…";
  void refreshDesktop(desktop);
};
$("closeDesktop").onclick = closeDesktop;
function desktopInput(input) {
  const viewer = desktop;
  if (!viewer?.sessionId || viewer.queued >= 32) return;
  const sessionId = viewer.sessionId;
  viewer.queued++;
  viewer.input = viewer.input.then(async () => {
    await viewer.refresh?.catch(() => {});
    if (desktop === viewer && sessionId === viewer.sessionId) await desktopRequest(viewer, { ...input, sessionId });
  }).catch((failure) => {
    if (desktop === viewer) $("desktopStatus").textContent = failure.message;
  }).finally(() => { viewer.queued--; });
}
function desktopPoint(event) {
  const bounds = desktopFrame.getBoundingClientRect();
  const x = Math.max(0, Math.min(desktopFrame.width - 1, Math.floor((event.clientX - bounds.left) * desktopFrame.width / bounds.width)));
  const y = Math.max(0, Math.min(desktopFrame.height - 1, Math.floor((event.clientY - bounds.top) * desktopFrame.height / bounds.height)));
  return { x, y };
}
desktopFrame.addEventListener("pointerdown", (event) => {
  if (event.button > 2 || !desktop) return;
  event.preventDefault();
  desktopFrame.focus();
  desktop.pointerStart = desktopPoint(event);
  desktopFrame.setPointerCapture(event.pointerId);
});
desktopFrame.addEventListener("pointerup", (event) => {
  const start = desktop?.pointerStart;
  if (!start || event.button > 2) return;
  delete desktop.pointerStart;
  const end = desktopPoint(event);
  const moved = Math.hypot(end.x - start.x, end.y - start.y) > 4;
  if (event.button === 0 && moved) desktopInput({ kind: "drag", start, end });
  else desktopInput({ kind: "click", ...end, button: event.button + 1 });
});
desktopFrame.addEventListener("contextmenu", (event) => event.preventDefault());
desktopFrame.addEventListener("wheel", (event) => {
  event.preventDefault();
  if (event.deltaY) desktopInput({ kind: "click", ...desktopPoint(event), button: event.deltaY < 0 ? 4 : 5 });
}, { passive: false });
desktopFrame.addEventListener("keydown", (event) => {
  if (event.metaKey || event.isComposing) return;
  if (event.shiftKey && event.key === "Escape") {
    event.preventDefault();
    $("closeDesktop").focus();
    return;
  }
  const named = { Enter: "Return", Backspace: "BackSpace", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left",
    ArrowRight: "Right", PageUp: "Prior", PageDown: "Next", " ": "space" };
  if ([...event.key].length === 1 && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    desktopInput({ kind: "text", value: event.key });
  } else if (Object.hasOwn(named, event.key) || /^(?:[A-Za-z0-9]|Delete|Escape|Tab|Home|End|Insert|F(?:[1-9]|1[0-2]))$/.test(event.key)) {
    event.preventDefault();
    const modifiers = [event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift"].filter(Boolean);
    const key = named[event.key] ?? (event.key.length === 1 ? event.key.toLowerCase() : event.key);
    desktopInput({ kind: "key", key: [...modifiers, key].join("+") });
  }
});
$("reloadTasks").onclick = () => loaders.tasks(selection).catch(error);
for (const [id, kind] of [["runDream", "dream"], ["runDecay", "decay"]]) $(id).onclick = () =>
  api(agentPath("cognition/run"), "POST", { kind }).then(() => loaders.cognition(selection)).catch(error);
function download(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a"); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 500);
}
bind("sendSms", async (input, form) => {
  if (!window.confirm("Send this SMS to " + input.to + "?")) return;
  await api(agentPath("communications/sms"),"POST",{...input,idempotencyKey:crypto.randomUUID()});
  form.reset();
  await loaders.communications(selection);
});
bind("projection", async ({ project }) => {
  const view = await api(agentPath("knowledge/projection?project=" + encodeURIComponent(project)));
  $("projectionText").textContent = view.content;
  $("downloadKnowledge").hidden = false;
  $("downloadKnowledge").onclick = () => download(view.file, view.content, "text/markdown");
});

async function refreshMemory(query = {}) {
  const current = agent.id;
  const params = new URLSearchParams(query);
  const [rows, history, graph] = await Promise.all([api(agentPath("memory?" + params)), api(agentPath("history")), api(agentPath("graph?" + params))]);
  if (agent?.id !== current) return;
  renderGraph(graph);
  list("graph", rows, (el, memory) => item(el, memory.content, "Valid " + formatTime(memory.valid_from) + " · known " +
    formatTime(memory.recorded_from) + " · " + memory.source, memory.recorded_to === null && identity.role !== "viewer" ? "Correct" : null, () => {
    selectedMemory = memory.id;
    $("correction").hidden = false;
    $("correct").elements.content.value = memory.content;
  }), "No records at the selected times");
  list("history", history, (el, memory) => item(el, memory.content, formatTime(memory.recorded_from) + " · " + memory.reason), "No version history");
}
bind("time", refreshMemory);
bind("observe", async (input, form) => { await api(agentPath("memory"), "POST", input); form.reset(); await refreshMemory(); });
bind("correct", async (input, form) => {
  if (!selectedMemory) throw Error("Select a record");
  await api(agentPath("memory/" + selectedMemory + "/correct"), "POST", input);
  form.reset(); selectedMemory = null; $("correction").hidden = true; await refreshMemory();
});
bind("recall", async (input) => {
  const data = await api(agentPath("recall"), "POST", input);
  list("recallResults", data.results, (el, row) => item(el, row.memory.content, row.memory.source + " · " + row.score.toFixed(3)), "No relevant records");
  item($("recallResults"), data.mode + " retrieval", data.vectorUnavailable);
});
function renderGraph(g){const svg=$('graphCanvas'),ns='http://www.w3.org/2000/svg';svg.replaceChildren();const make=(tag,attrs,parent=svg)=>{const e=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,String(v));parent.append(e);return e};const cx=g.width/2,cy=g.height/2;for(const r of [100,190,280])make('ellipse',{cx,cy,rx:r*1.35,ry:r,fill:'none',stroke:'#23313a','stroke-dasharray':'3 7'});const by=new Map(g.nodes.map(n=>[n.id,n]));for(const n of g.nodes)if(n.live)make('line',{x1:cx,y1:cy,x2:n.x,y2:n.y,stroke:'#355a54','stroke-width':1});for(const e of g.edges){const a=by.get(e.from),b=by.get(e.to);if(a&&b)make('line',{x1:a.x,y1:a.y,x2:b.x,y2:b.y,stroke:'#ac91df','stroke-width':1.5,'stroke-dasharray':'4 5'})}make('circle',{cx,cy,r:27,fill:'#1e3936',stroke:'#6ddbc0','stroke-width':2});const name=make('text',{x:cx,y:cy+5,fill:'#ecf0f2','text-anchor':'middle','font-size':15});name.textContent=g.agent.name;for(const n of g.nodes){const group=make('g',{class:'graph-node',tabindex:0,role:'button','aria-label':n.title});make('circle',{cx:n.x,cy:n.y,r:n.live?10:7,fill:n.live?'#6ddbc0':'#63717d',stroke:'#101418','stroke-width':2},group);const t=make('title',{},group);t.textContent=n.title;const choose=()=>{$('graphNotice').textContent=n.title+' — '+n.changeReason+' · '+n.summary};group.addEventListener('click',choose);group.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();choose()}})}$('graphNotice').textContent=g.truncated?'History capped at 1,000 rows; this graph is incomplete.':'Select a node to inspect its source and change reason.'}
