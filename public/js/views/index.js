/**
 * Route registry: one entry per view. Views load on first visit, so the
 * console's first paint ships only the shell.
 *
 * needsAgent: the view works on the selected agent.
 * ownerOnly: tenant owners only (not agent-bound tokens).
 * full: the view fills the frame instead of scrolling a page.
 */
export const GROUPS = ["Workspace", "Operate", "Knowledge", "System"];

export const ROUTES = [
  { id: "overview", title: "Overview", group: "Workspace", icon: "home", load: () => import("./overview.js") },
  { id: "graph", title: "Knowledge graph", group: "Workspace", icon: "graph", needsAgent: true, full: true, tag: "Live", load: () => import("./graph/view.js") },
  { id: "chat", title: "Conversation", group: "Workspace", icon: "message", needsAgent: true, full: true, load: () => import("./chat.js") },
  { id: "objectives", title: "Objectives", group: "Operate", icon: "target", load: () => import("./objectives.js") },
  { id: "tasks", title: "Execution", group: "Operate", icon: "tasks", needsAgent: true, load: () => import("./tasks.js") },
  { id: "workstation", title: "Workstation", group: "Operate", icon: "monitor", needsAgent: true, load: () => import("./workstation.js") },
  { id: "devices", title: "Devices", group: "Operate", icon: "devices", ownerOnly: true, load: () => import("./devices.js") },
  { id: "memory", title: "Memory", group: "Knowledge", icon: "database", needsAgent: true, load: () => import("./memory.js") },
  { id: "cognition", title: "Reflection", group: "Knowledge", icon: "sparkles", needsAgent: true, load: () => import("./cognition.js") },
  { id: "procedures", title: "Procedures", group: "Knowledge", icon: "book", needsAgent: true, load: () => import("./procedures.js") },
  { id: "git", title: "Git knowledge", group: "Knowledge", icon: "git", needsAgent: true, load: () => import("./git.js") },
  { id: "agents", title: "Agents", group: "System", icon: "users", load: () => import("./agents.js") },
  { id: "communications", title: "Communications", group: "System", icon: "phone", needsAgent: true, load: () => import("./communications.js") },
  { id: "activity", title: "Activity", group: "System", icon: "activity", ownerOnly: true, load: () => import("./activity.js") },
  { id: "health", title: "Health", group: "System", icon: "pulse", load: () => import("./health.js") },
  { id: "settings", title: "Settings", group: "System", icon: "settings", ownerOnly: true, needsAgent: true, load: () => import("./settings.js") },
];

export const routeById = (id) => ROUTES.find((route) => route.id === id);
