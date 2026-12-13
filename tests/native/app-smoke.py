"""Launch check for the built Operator app: the native app starts, its desktop host starts Operator's
core, and quitting stops the host (the core keeps running until it is stopped, as designed).

    python3 tests/native/app-smoke.py path/to/Operator.app/Contents/MacOS/Operator
    xvfb-run -a python3 tests/native/app-smoke.py native/app/target/release/operator-app   # Linux

Runs with a disposable home, so it never touches the owner's data, keys or login items.
"""
import json, os, selectors, signal, subprocess, sys, tempfile, time
from pathlib import Path

exe = Path(sys.argv[1]).resolve()
contents = exe.parent.parent
daemon = contents / "Helpers/operatord"
repo = Path(__file__).resolve().parents[2]

with tempfile.TemporaryDirectory(prefix="operator-smoke-") as home:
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
    started = time.monotonic()
    proc = subprocess.Popen([str(exe)], env=env, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output, ready = b"", None
    try:
        with selectors.DefaultSelector() as poll:
            poll.register(proc.stdout, selectors.EVENT_READ)
            while time.monotonic() - started < 90 and proc.poll() is None and ready is None:
                if poll.select(0.5):
                    chunk = os.read(proc.stdout.fileno(), 65536)
                    output += chunk
                    for line in output.decode(errors="replace").splitlines():
                        if line.startswith("Operator host ready: "):
                            ready = json.loads(line[len("Operator host ready: "):])
        elapsed = time.monotonic() - started
        print(output.decode(errors="replace")[-2500:])
        assert ready is not None, "the app's host never reported ready"
        assert ready.get("core") is True, f"the host started without Operator's core: {ready}"
        print(f"app-smoke: host ready with the core in {elapsed:.1f}s: {json.dumps(ready)}")
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
        if daemon.is_file():
            subprocess.run([str(daemon), "stop", "--dir", os.path.join(home, ".operator/daemon")], env=env, capture_output=True, timeout=30)
