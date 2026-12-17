"""Launch check and resource benchmark for the built Operator app.

    python3 tests/native/app-smoke.py path/to/Operator.app/Contents/MacOS/Operator [--report out.json] [--idle 10] [--settle 15] [--expect-installed]
    xvfb-run -a python3 tests/native/app-smoke.py native/app/target/release/operator-app   # Linux

It checks, and measures:
  1. cold start: the app starts its host, and the host starts Operator's core (time to "ready");
  2. start-up and idle cost: the CPU time every Operator process (the app and its web view, its host,
     operatord and the agent host) used to start and settle (--settle seconds), then their CPU and
     memory over --idle seconds, from cumulative CPU time, not an instantaneous guess. On macOS the
     web view's WebKit service processes are started by launchd, not the app, so the ones that
     appeared after the launch are counted with it;
  3. quit: the app and its host exit, and the core keeps running in the background;
  4. warm start: launched again, the app connects to the running core (time to "ready").
With --expect-installed (an app in /Applications), it also checks that the copy knows it is the
installed Operator: its location is Applications, it is the canonical copy, it may own the core, and
it recorded itself where the Chrome launcher looks for it.
Runs with a disposable home, so it never touches the owner's data, keys or login items.
"""
import json, os, platform, re, selectors, signal, subprocess, sys, tempfile, time
from pathlib import Path

args = sys.argv[1:]
exe = Path(args[0]).resolve()
report = args[args.index("--report") + 1] if "--report" in args else None
idle_s = float(args[args.index("--idle") + 1]) if "--idle" in args else 10.0
settle_s = float(args[args.index("--settle") + 1]) if "--settle" in args else 15.0
expect_installed = "--expect-installed" in args
contents = exe.parent.parent
daemon = contents / "Helpers/operatord"
repo = Path(__file__).resolve().parents[2]
LINUX = sys.platform.startswith("linux")
TICK = os.sysconf("SC_CLK_TCK") if LINUX else 100


def processes():
    """pid -> (ppid, rss_kb, cpu_seconds, command) for every process."""
    out = {}
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,rss=,time=,command="], capture_output=True, text=True).stdout
    for line in rows.splitlines():
        parts = line.split(None, 4)
        if len(parts) < 5:
            continue
        pid, ppid, rss, t, cmd = int(parts[0]), int(parts[1]), int(parts[2]), parts[3], parts[4]
        out[pid] = [ppid, rss, cpu_time(pid, t), cmd]
    return out


def cpu_time(pid, t):
    if LINUX:  # ps rounds to whole seconds on Linux; /proc has clock ticks
        try:
            fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
            return (int(fields[11]) + int(fields[12])) / TICK
        except (OSError, IndexError, ValueError):
            return 0.0
    days, _, rest = t.rpartition("-")
    secs = 0.0
    for p in rest.split(":"):
        secs = secs * 60 + float(p)
    return secs + (int(days) * 86400 if days else 0)


def tree(roots, procs):
    """The given pids and all their descendants."""
    found, frontier = set(), [r for r in roots if r in procs]
    while frontier:
        p = frontier.pop()
        if p in found:
            continue
        found.add(p)
        frontier.extend(c for c, v in procs.items() if v[0] == p)
    return found


def webkit_services(procs, before):
    """macOS runs a web view's content, network and GPU work in WebKit service processes that
    launchd starts (their parent is not the app); count the ones that appeared after the launch."""
    if LINUX:
        return set()
    return {p for p, v in procs.items() if p not in before and "com.apple.WebKit." in v[3]}


def daemon_pid(env, home):
    if not daemon.is_file():
        return None
    r = subprocess.run([str(daemon), "status", "--dir", os.path.join(home, ".operator/daemon")], env=env, capture_output=True, text=True)
    if r.returncode != 0:
        return None
    # The core's own pid is the top-level field. (Nested objects carry pids too: since v18 the
    # registered app, `owner_app`, which sorts before `pid`, holds the desktop host's.)
    try:
        pid = json.loads(r.stdout).get("pid")
    except ValueError:
        return None
    return pid if isinstance(pid, int) else None


def launch(env):
    started = time.monotonic()
    proc = subprocess.Popen([str(exe)], env=env, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output, ready = b"", None
    with selectors.DefaultSelector() as poll:
        poll.register(proc.stdout, selectors.EVENT_READ)
        while time.monotonic() - started < 90 and proc.poll() is None and ready is None:
            if poll.select(0.5):
                output += os.read(proc.stdout.fileno(), 65536)
                # Complete lines only: a read can end partway through one.
                for line in output.decode(errors="replace").split("\n")[:-1]:
                    if line.startswith("Operator host ready: "):
                        ready = json.loads(line[len("Operator host ready: "):])
    elapsed = time.monotonic() - started
    if ready is None:
        print(output.decode(errors="replace")[-2500:])
    return proc, ready, elapsed, output


def quit_app(proc):
    """SIGTERM the app (the host follows it when its stdin closes). Returns seconds to exit."""
    t = time.monotonic()
    os.kill(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=5)
        return None
    return time.monotonic() - t


def logs(home):
    """The host's and the core's logs, for a failed start."""
    found = []
    for rel in ("Library/Logs/Operator/host.log", ".operator/logs/app.log", ".operator/daemon/operatord.log"):
        f = Path(home) / rel
        if f.is_file():
            found.append(f"--- {rel} ---\n" + f.read_text(errors="replace")[-3000:])
    return "\n".join(found) or "(no logs written)"


# Under /tmp: macOS's per-user temporary folder (/var/folders/…) is long enough to push the core's
# socket path past the 100-byte Unix socket limit, which operatord refuses. A real home is short.
with tempfile.TemporaryDirectory(prefix="operator-smoke-", dir="/tmp" if os.path.isdir("/tmp") else None) as home:
    env = {k: v for k, v in os.environ.items() if not k.startswith("OPERATOR_")}
    env.update({"HOME": home, "OPERATOR_HOME": os.path.join(home, ".operator")})
    if not daemon.is_file():
        # Not inside an app bundle: the app runs the repository's host with this machine's Node.
        env["OPERATOR_REPO"] = str(repo)
        env.setdefault("OPERATOR_NODE", "node")
        built = repo / "native/operatord/target/release/operatord"
        if built.is_file():
            env["OPERATOR_DAEMON_BIN"] = str(built)
            daemon = built
    result = {"platform": f"{platform.system()} {platform.machine()}", "app": str(exe), "settle_seconds": settle_s, "idle_seconds": idle_s}
    proc = None
    try:
        # 1. Cold start.
        prelaunch = set(processes())
        proc, ready, cold, output = launch(env)
        if ready is None or ready.get("core") is not True:
            print(logs(home))
        assert ready is not None, "the app's host never reported ready"
        assert ready.get("core") is True, f"the host started without Operator's core: {ready}"
        result["cold_start_s"] = round(cold, 2)
        result["version"] = ready.get("version")
        result["install"] = ready.get("install")
        if expect_installed:
            bundle = str(contents.parent)
            inst = ready.get("install") or {}
            assert inst.get("location") in ("applications", "user_applications"), f"the app does not see itself in Applications: {inst}"
            assert inst.get("canonical") == bundle and inst.get("mayOwn") is True, f"the copy in Applications is not the installed Operator: {inst}"
            rec_path = Path(home) / ".operator/install/current.json"
            rec = json.loads(rec_path.read_text()) if rec_path.is_file() else {}
            assert rec.get("app") == bundle, f"the installation record does not name this copy: {rec}"
            print(f"app-smoke: launched from {bundle}: the installed copy, recorded for the Chrome launcher")
        print(f"app-smoke: cold start, host ready with the core in {cold:.2f}s")

        # 2. Idle cost of every Operator process.
        # The first load and paint of the window is start-up work; idle is measured after it.
        time.sleep(max(0.0, settle_s - cold))
        dpid = daemon_pid(env, home)
        before = processes()
        mine = tree([proc.pid] + ([dpid] if dpid else []), before) | webkit_services(before, prelaunch)
        result["startup_cpu_s"] = round(sum(before[p][2] for p in mine), 2)
        print(f"app-smoke: start-up used {result['startup_cpu_s']}s of CPU across Operator's processes in the first {settle_s:.0f}s")
        t0 = time.monotonic()
        time.sleep(idle_s)
        after = processes()
        span = time.monotonic() - t0
        mine_after = tree([proc.pid] + ([dpid] if dpid else []), after) | webkit_services(after, prelaunch)
        rows = []
        for pid in sorted(mine_after):
            ppid, rss, cpu, cmd = after[pid]
            cpu0 = before.get(pid, [0, 0, cpu, ""])[2] if pid in mine else 0.0
            name = Path(cmd.split()[0]).name
            if "shell.js" in cmd: name = "desktop host (node shell.js)"
            elif "host.js" in cmd: name = "agent host (node host.js)"
            elif "operatord" in cmd: name = "operatord"
            elif "com.apple.WebKit." in cmd: name = "web view: " + Path(cmd.split()[0]).name.replace("com.apple.WebKit.", "WebKit ")
            elif pid == proc.pid: name = "app"
            rows.append({"pid": pid, "name": name, "rss_mb": round(rss / 1024, 1), "cpu_pct": round(100 * max(0.0, cpu - cpu0) / span, 2)})
        result["idle"] = {
            "processes": rows,
            "total_rss_mb": round(sum(r["rss_mb"] for r in rows), 1),
            "total_cpu_pct": round(sum(r["cpu_pct"] for r in rows), 2),
        }
        for r in rows:
            print(f"app-smoke:   {r['name']:<32} {r['rss_mb']:>8.1f} MB {r['cpu_pct']:>7.2f}% CPU")
        print(f"app-smoke: idle over {span:.1f}s: {result['idle']['total_rss_mb']} MB, {result['idle']['total_cpu_pct']}% CPU (100% is one core)")
        names = {r["name"] for r in rows}
        assert "desktop host (node shell.js)" in names and "operatord" in names, f"missing Operator processes: {names}"

        # 3. Quit: the app and host exit; the core keeps running for background work.
        host_pids = [r["pid"] for r in rows if r["name"] == "desktop host (node shell.js)"]
        q = quit_app(proc)
        assert q is not None, "the app did not quit within 20 seconds"
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and any(p in processes() for p in host_pids):
            time.sleep(0.2)
        assert not any(p in processes() for p in host_pids), "the desktop host kept running after the app quit"
        assert daemon_pid(env, home) == dpid, "the core should keep running after the app quits"
        result["quit_s"] = round(q, 2)
        print(f"app-smoke: quit in {q:.2f}s; the host exited and the core kept running")

        # 4. Warm start: the core is already running.
        proc, ready, warm, _ = launch(env)
        assert ready is not None and ready.get("core") is True, f"warm start failed: {ready}"
        assert daemon_pid(env, home) == dpid, "the warm start should reuse the running core"
        result["warm_start_s"] = round(warm, 2)
        print(f"app-smoke: warm start, host ready with the running core in {warm:.2f}s")
        quit_app(proc)
        proc = None
    finally:
        if proc is not None and proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
        if daemon.is_file():
            subprocess.run([str(daemon), "stop", "--dir", os.path.join(home, ".operator/daemon")], env=env, capture_output=True, timeout=30)
    if report:
        Path(report).parent.mkdir(parents=True, exist_ok=True)
        Path(report).write_text(json.dumps(result, indent=2) + "\n")
        print(f"app-smoke: report written to {report}")
