#!/usr/bin/env python3
"""agentd: the in-sandbox process supervisor for Avraxe sandboxes (stdlib only).

Runs inside every sandbox as the sandbox user. The broker talks to it only through
`docker exec` of this same file, so it opens no network port:

  agentd.py serve                      daemon (started by sandbox-init); socket /tmp/avraxe/agentd.sock
  agentd.py ctl <base64 json request>  one request to the daemon, prints one JSON response
  agentd.py follow <name> <stdout|stderr> <offset> <seconds>
                                       stream a process log from a byte offset until the process
                                       has exited and the log is drained, or <seconds> pass

Managed processes are long-running programs (agent runtimes, servers, a persistent
browser) or MCP stdio servers. Their registry, logs and status live in the persistent
workspace (/workspace/.avraxe/procs/<name>/), so a new sandbox on the same workspace
restarts them ("recover"). Secret values are never written to disk: the broker supplies
them on start and again on recover.
"""
import base64, fcntl, json, os, signal, socket, socketserver, subprocess, sys, threading, time

ROOT = os.environ.get("AVRAXE_AGENTD_ROOT", "/workspace/.avraxe/procs")
SOCK = os.environ.get("AVRAXE_AGENTD_SOCKET", "/tmp/avraxe/agentd.sock")
MAX_LOG = int(os.environ.get("AVRAXE_AGENTD_MAX_LOG_BYTES", str(10 * 1024 * 1024)))
NAME_OK = lambda n: isinstance(n, str) and 0 < len(n) <= 40 and n[0].isalnum() and all(c.isalnum() or c == "-" for c in n) and n == n.lower()
now = lambda: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class Conflict(Exception):
    pass


def atomic_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


class Proc:
    def __init__(self, spec):
        self.spec = spec
        self.dir = os.path.join(ROOT, spec["name"])
        self.popen = None
        self.state = "stopped"
        self.exit_code = None
        self.restarts = 0
        self.started_at = None
        self.stopping = False
        self.secrets = {}
        self.lock = threading.Lock()
        # MCP: pending request id -> [event, response]; recent server-initiated messages.
        self.pending = {}
        self.inbox = []

    # -- logs -----------------------------------------------------------------
    def log_path(self, stream):
        return os.path.join(self.dir, f"{stream}.log")

    def rotate_if_needed(self, stream):
        p = self.log_path(stream)
        try:
            if os.path.getsize(p) > MAX_LOG:
                os.replace(p, p + ".1")
        except FileNotFoundError:
            pass

    def write_status(self):
        atomic_json(os.path.join(self.dir, "status.json"), self.status())

    def status(self):
        return {"name": self.spec["name"], "kind": self.spec.get("kind", "process"), "state": self.state,
                "pid": self.popen.pid if self.popen and self.popen.poll() is None else None,
                "exitCode": self.exit_code, "restarts": self.restarts, "startedAt": self.started_at,
                "restart": self.spec.get("restart", "never"), "argv": self.spec["argv"],
                "secrets": sorted(self.spec.get("secrets", [])),
                "logBytes": {s: (os.path.getsize(self.log_path(s)) if os.path.exists(self.log_path(s)) else 0) for s in ("stdout", "stderr")}}

    # -- lifecycle --------------------------------------------------------------
    def start(self):
        with self.lock:
            if self.popen and self.popen.poll() is None:
                return
            missing = [k for k in self.spec.get("secrets", []) if k not in self.secrets]
            if missing:
                self.state = "waiting-secrets"
                self.write_status()
                return
            os.makedirs(self.dir, exist_ok=True)
            for s in ("stdout", "stderr"):
                self.rotate_if_needed(s)
            env = dict(os.environ)
            env.update(self.spec.get("env", {}))
            env.update(self.secrets)
            env["AVRAXE_PROCESS"] = self.spec["name"]
            mcp = self.spec.get("kind") == "mcp"
            out = open(self.log_path("stdout"), "ab")
            err = open(self.log_path("stderr"), "ab")
            try:
                self.popen = subprocess.Popen(
                    self.spec["argv"], cwd=self.spec.get("cwd") or "/workspace", env=env,
                    stdin=subprocess.PIPE if (mcp or self.spec.get("stdin")) else subprocess.DEVNULL,
                    stdout=subprocess.PIPE if mcp else out, stderr=err, start_new_session=True)
            except OSError as e:
                err.write(f"[agentd {now()}] failed to start: {e}\n".encode())
                out.close(); err.close()
                self.state, self.exit_code = "failed", 127
                self.write_status()
                return
            out_keep = out if mcp else None
            if not mcp:
                out.close()
            err.close()
            self.state, self.exit_code, self.started_at, self.stopping = "running", None, now(), False
            self.write_status()
            if mcp:
                threading.Thread(target=self.read_mcp, args=(self.popen, out_keep), daemon=True).start()
            threading.Thread(target=self.wait, args=(self.popen,), daemon=True).start()

    def wait(self, popen):
        code = popen.wait()
        with self.lock:
            if popen is not self.popen:
                return
            self.exit_code = code
            self.state = "stopped" if self.stopping else ("exited" if code == 0 else "failed")
            for ev in self.pending.values():
                ev[1] = {"error": "process exited"}
                ev[0].set()
            self.pending.clear()
            self.write_status()
            policy = self.spec.get("restart", "never")
            again = not self.stopping and (policy == "always" or (policy == "on-failure" and code != 0))
            limit = int(self.spec.get("maxRestarts", 10))
            if again and self.restarts >= limit:
                self.state = "gave-up"
                self.write_status()
                again = False
        if again:
            delay = min(30, 2 ** min(self.restarts, 5))
            time.sleep(delay)
            with self.lock:
                if self.stopping:
                    return
                self.restarts += 1
            self.start()

    def stop(self, grace=5.0):
        with self.lock:
            self.stopping = True
            p = self.popen
        if p and p.poll() is None:
            try:
                os.killpg(p.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            deadline = time.time() + grace
            while p.poll() is None and time.time() < deadline:
                time.sleep(0.1)
            if p.poll() is None:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                p.wait()
        with self.lock:
            self.state = "stopped"
            self.write_status()

    # -- stdin / MCP ----------------------------------------------------------------
    def write_stdin(self, data: bytes):
        p = self.popen
        if not p or p.poll() is not None or not p.stdin:
            raise RuntimeError("process is not running with stdin")
        p.stdin.write(data)
        p.stdin.flush()

    def read_mcp(self, popen, log):
        for line in popen.stdout:
            log.write(line); log.flush()
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            key = json.dumps(msg.get("id")) if isinstance(msg, dict) and "id" in msg and ("result" in msg or "error" in msg) else None
            with self.lock:
                if key is not None and key in self.pending:
                    self.pending[key][1] = msg
                    self.pending[key][0].set()
                else:
                    self.inbox = (self.inbox + [msg])[-100:]
        log.close()

    def mcp(self, message, timeout):
        if self.spec.get("kind") != "mcp":
            raise RuntimeError("not an MCP server process")
        key = json.dumps(message["id"]) if isinstance(message, dict) and "id" in message else None
        ev = [threading.Event(), None]
        if key is not None:
            with self.lock:
                self.pending[key] = ev
        self.write_stdin((json.dumps(message) + "\n").encode())
        if key is None:
            return {"accepted": True}
        if not ev[0].wait(timeout):
            with self.lock:
                self.pending.pop(key, None)
            raise TimeoutError("MCP server did not answer in time")
        return {"response": ev[1]}


class Supervisor:
    """One supervisor per workspace: several sessions may share a workspace, but only the
    agentd holding the workspace lock runs its processes; the others stay passive and
    take over when the holder's sandbox goes away."""

    def __init__(self):
        self.procs = {}
        self.lock = threading.Lock()
        self.active = False
        os.makedirs(ROOT, exist_ok=True)
        self.lockfile = open(os.path.join(os.path.dirname(ROOT), "agentd.lock"), "a")
        if not self.try_lock():
            threading.Thread(target=self.wait_for_lock, daemon=True).start()

    def try_lock(self):
        try:
            fcntl.flock(self.lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return False
        self.active = True
        self.load()
        return True

    def wait_for_lock(self):
        while not self.try_lock():
            time.sleep(5)

    def load(self):
        for name in sorted(os.listdir(ROOT)):
            spec_path = os.path.join(ROOT, name, "spec.json")
            if NAME_OK(name) and os.path.exists(spec_path):
                with open(spec_path) as f:
                    proc = Proc(json.load(f))
                self.procs[name] = proc
                proc.restarts = 0
                if proc.spec.get("restart", "never") != "never":
                    proc.start()   # waits for secrets if it needs any
                else:
                    proc.state = "stopped"; proc.write_status()

    def on_disk(self):
        out = []
        for name in sorted(os.listdir(ROOT)):
            try:
                with open(os.path.join(ROOT, name, "status.json")) as f:
                    out.append(json.load(f))
            except (FileNotFoundError, ValueError, NotADirectoryError):
                pass
        return out

    def handle(self, req):
        op = req.get("op")
        if op == "ping":
            return {"ok": True, "supervising": self.active, "processes": len(self.procs)}
        if op == "list":
            return {"supervising": self.active, "processes": [p.status() for p in self.procs.values()] if self.active else self.on_disk()}
        if not self.active:
            raise Conflict("another session on this workspace supervises its processes")
        if op == "recover":
            started = []
            for name, values in (req.get("secrets") or {}).items():
                p = self.procs.get(name)
                if p:
                    p.secrets = dict(values)
                    if p.state == "waiting-secrets":
                        p.start(); started.append(name)
            return {"started": started, "processes": [p.status() for p in self.procs.values()]}
        name = req.get("name")
        if not NAME_OK(name):
            raise ValueError("name must be 1-40 lowercase letters, digits or dashes")
        if op == "start":
            spec = {k: req[k] for k in ("name", "argv", "cwd", "env", "secrets", "restart", "maxRestarts", "kind", "stdin") if k in req}
            if not isinstance(spec.get("argv"), list) or not spec["argv"] or not all(isinstance(a, str) for a in spec["argv"]):
                raise ValueError("argv must be a non-empty list of strings")
            if spec.get("restart", "never") not in ("never", "on-failure", "always"):
                raise ValueError("restart must be never, on-failure or always")
            if spec.get("kind", "process") not in ("process", "mcp"):
                raise ValueError("kind must be process or mcp")
            with self.lock:
                existing = self.procs.get(name)
                if existing and existing.popen and existing.popen.poll() is None:
                    raise Conflict("a process with that name is running; stop it first")
                if not existing and len(self.procs) >= int(req.get("maxProcesses", 8)):
                    raise ValueError("process limit reached for this workspace")
                proc = Proc(spec)
                proc.secrets = dict(req.get("secretValues") or {})
                os.makedirs(proc.dir, exist_ok=True)
                atomic_json(os.path.join(proc.dir, "spec.json"), spec)
                self.procs[name] = proc
            proc.start()
            return proc.status()
        proc = self.procs.get(name)
        if not proc:
            raise KeyError("no such process")
        if op == "status":
            return proc.status()
        if op == "stop":
            proc.stop(float(req.get("grace", 5)))
            if req.get("remove"):
                with self.lock:
                    self.procs.pop(name, None)
                for f in ("spec.json", "status.json"):
                    try: os.remove(os.path.join(proc.dir, f))
                    except FileNotFoundError: pass
            return proc.status()
        if op == "restart":
            proc.stop(float(req.get("grace", 5)))
            proc.restarts = 0
            proc.start()
            return proc.status()
        if op == "stdin":
            proc.write_stdin(base64.b64decode(req.get("dataBase64", "")))
            return {"written": True}
        if op == "mcp":
            return proc.mcp(req.get("message"), float(req.get("timeoutMs", 30000)) / 1000)
        if op == "inbox":
            with proc.lock:
                msgs, proc.inbox = proc.inbox, []
            return {"messages": msgs}
        raise ValueError("unknown op")


def serve():
    proxy_sock = "/run/egress/proxy.sock"
    if os.path.exists(proxy_sock):
        subprocess.Popen(["socat", "TCP-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork", f"UNIX-CONNECT:{proxy_sock}"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    os.makedirs(os.path.dirname(SOCK), exist_ok=True)
    try: os.remove(SOCK)
    except FileNotFoundError: pass
    sup = Supervisor()

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                req = json.loads(self.rfile.readline())
                resp = {"ok": True, "result": sup.handle(req)}
            except Conflict as e:
                resp = {"ok": False, "code": "CONFLICT", "error": str(e)}
            except KeyError as e:
                resp = {"ok": False, "code": "NOT_FOUND", "error": str(e).strip("'\"")}
            except (ValueError, TypeError, RuntimeError, TimeoutError) as e:
                resp = {"ok": False, "code": "BAD_REQUEST" if not isinstance(e, TimeoutError) else "TIMEOUT", "error": str(e)}
            except Exception as e:  # never let one request kill the supervisor
                resp = {"ok": False, "code": "ERROR", "error": f"{type(e).__name__}: {e}"}
            self.wfile.write((json.dumps(resp) + "\n").encode())

    class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
        daemon_threads = True

    def shutdown(*_):
        for p in list(sup.procs.values()):
            p.stop(2)
        os._exit(0)
    signal.signal(signal.SIGTERM, shutdown)
    with Server(SOCK, Handler) as srv:
        os.chmod(SOCK, 0o600)
        srv.serve_forever()


def ctl(arg):
    req = json.loads(base64.b64decode(arg))
    # Secret values come through the exec environment, never argv (argv is visible in ps).
    extra = os.environ.pop("AVRAXE_CTL_SECRETS", "")
    if extra:
        values = json.loads(base64.b64decode(extra))
        req["secretValues" if req.get("op") == "start" else "secrets"] = values
    req = json.dumps(req).encode()
    deadline = time.time() + 10
    while True:
        try:
            s = socket.socket(socket.AF_UNIX); s.connect(SOCK); break
        except OSError:
            if time.time() > deadline:
                print(json.dumps({"ok": False, "code": "UNAVAILABLE", "error": "agentd is not running"})); return 1
            time.sleep(0.2)
    s.sendall(req + b"\n")
    buf = b""
    while not buf.endswith(b"\n"):
        chunk = s.recv(65536)
        if not chunk: break
        buf += chunk
    sys.stdout.write(buf.decode()); return 0


def follow(name, stream, offset, seconds):
    if not NAME_OK(name) or stream not in ("stdout", "stderr"):
        return 2
    path = os.path.join(ROOT, name, f"{stream}.log")
    status_path = os.path.join(ROOT, name, "status.json")
    pos, end, out = int(offset), time.time() + float(seconds), sys.stdout.buffer
    while time.time() < end:
        try:
            size = os.path.getsize(path)
        except FileNotFoundError:
            size = 0
        if size < pos:          # rotated
            pos = 0
        if size > pos:
            with open(path, "rb") as f:
                f.seek(pos); data = f.read(min(size - pos, 1 << 20))
            out.write(data); out.flush(); pos += len(data)
            continue
        try:
            with open(status_path) as f:
                if json.load(f).get("state") not in ("running", "waiting-secrets"):
                    break
        except (FileNotFoundError, ValueError):
            break
        time.sleep(0.2)
    return 0


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "serve":
        serve()
    elif cmd == "ctl" and len(sys.argv) == 3:
        sys.exit(ctl(sys.argv[2]))
    elif cmd == "follow" and len(sys.argv) == 6:
        sys.exit(follow(*sys.argv[2:6]))
    else:
        print(__doc__); sys.exit(2)
