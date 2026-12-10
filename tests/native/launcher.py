"""Smoke-test only the supplied build, using a disposable browser profile."""
import os, selectors, signal, subprocess, sys, tempfile, time
from pathlib import Path

app=Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory(prefix="operator-test-") as profile:
    command=[str(app/"Contents/MacOS/Operator")]
    env={**os.environ,"OPERATOR_PROFILE":profile}
    proc=subprocess.Popen(command,env=env,start_new_session=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    try:
        end=time.monotonic()+30
        output=b""
        with selectors.DefaultSelector() as poll:
            poll.register(proc.stdout,selectors.EVENT_READ)
            while time.monotonic()<end and proc.poll() is None and b"Operator workspace opened." not in output:
                if poll.select(0.5):
                    output+=os.read(proc.stdout.fileno(),4096)
        print(output.decode(errors="replace")[-1800:])
        assert b"Operator menu ready" in output and b"Operator workspace opened." in output
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid,signal.SIGTERM)
        proc.wait(timeout=12)
