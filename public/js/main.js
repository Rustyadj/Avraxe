/**
 * Console bootstrap: theme, session, and the switch between the sign-in
 * screen and the signed-in shell.
 */
import "./core/theme.js";
import { createApi } from "./core/api.js";
import { mount } from "./core/dom.js";
import { createLive } from "./core/live.js";
import { createShell } from "./ui/shell.js";
import { signInScreen } from "./ui/signin.js";

const SESSION_KEY = "avraxe.session";
const root = document.getElementById("root");
let session = null;

const remembered = () => { try { return sessionStorage.getItem(SESSION_KEY); } catch { return null; } };
const remember = (token) => { try { sessionStorage.setItem(SESSION_KEY, token); } catch { /* storage disabled */ } };
const forget = () => { try { sessionStorage.removeItem(SESSION_KEY); } catch { /* storage disabled */ } };

async function signIn(token, keep) {
  let ended = false;
  const api = createApi(token, { onUnauthorized: () => { if (!ended && session) signOut("Your session ended. Sign in again."); } });
  const identity = await api.get("me");
  const roster = await api.get("agents");
  if (keep) remember(token); else forget();
  const live = createLive(api);
  const shell = createShell({ api, live, identity, roster, onSignOut: () => signOut() });
  session = { live, shell, end: () => { ended = true; } };
  mount(root, shell.el);
  live.start();
}

function signOut(message) {
  if (session) {
    session.end();
    session.live.stop();
    session.shell.destroy();
    session = null;
  }
  forget();
  history.replaceState(null, "", location.pathname + location.search);
  showSignIn(message);
}

function showSignIn(message) {
  mount(root, signInScreen({ message, onSubmit: (token, keep) => signIn(token, keep) }));
}

async function start() {
  const token = remembered();
  if (!token) { showSignIn(); return; }
  try {
    await signIn(token, true);
  } catch {
    forget();
    showSignIn("Your saved session is no longer valid. Sign in again.");
  }
}

start();
