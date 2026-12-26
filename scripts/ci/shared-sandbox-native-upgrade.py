import json
import os
import pathlib
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request

product = pathlib.Path(sys.argv[1]).resolve()
output = product / "proof"
output.mkdir(mode=0o700)
home, state, checkout = (output / name for name in ("home", "state", "checkout"))
sandbox = state / "sandboxes"
for directory in (home, state, checkout, sandbox):
    directory.mkdir(mode=0o750)
windows = os.name == "nt"
if windows:
    subprocess.run(["icacls.exe", str(sandbox), "/grant", "*S-1-2-0:(OI)(CI)(RX)"], check=True)
else:
    sandbox.chmod(0o750)
managed = sandbox / "agent-aef12345"
nested = sandbox / "nested"
managed.mkdir(mode=0o700)
nested.mkdir(mode=0o740)
if not windows:
    nested.chmod(0o740)
(managed / "private.txt").write_bytes(b"private retained\n")
shared = sandbox / "report-deadbeef"
shared.write_bytes(b"shared retained\n")
link = sandbox / "latest-report"
try:
    link.symlink_to(shared.name)
except OSError as error:
    if not windows or getattr(error, "winerror", None) != 1314:
        raise
    link = None
(nested / "legacy.txt").write_bytes(b"nested retained\n")
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
config_path = state / "openclaw.json"
token = "synthetic-native-upgrade-token"
config = {
    "gateway": {"mode": "local", "port": port, "bind": "loopback", "auth": {"mode": "token", "token": token}},
    "agents": {"defaults": {"workspace": str(checkout), "skipBootstrap": True, "sandbox": {
        "mode": "all", "scope": "shared", "workspaceAccess": "none",
    }}},
}
config_path.write_text(json.dumps(config), encoding="utf-8")
config_path.chmod(0o600)
env = {
    **os.environ,
    "HOME": str(home),
    "USERPROFILE": str(home),
    "OPENCLAW_STATE_DIR": str(state),
    "OPENCLAW_CONFIG_PATH": str(config_path),
    "OPENCLAW_ALLOW_ROOT": "0",
    "OPENCLAW_SKIP_PROVIDERS": "1",
    "OPENCLAW_SKIP_CHANNELS": "1",
    "OPENCLAW_GATEWAY_TOKEN": token,
    "NO_COLOR": "1",
    "TERM": "dumb",
}
env.pop("DOCKER_CONTEXT", None)
session = "agent:main:native-upgrade"
active = None
node = shutil.which("node")
facts = {}


def step(name, value=True):
    facts[name] = value
    (output / "facts.json").write_text(json.dumps(facts, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    print(name, value, flush=True)


def cli(prefix, *args):
    return [node, str(product / (prefix + "-prefix") / "node_modules" / "openclaw" / "openclaw.mjs"), *args]


def rpc(prefix, method, params):
    result = subprocess.run(cli(prefix, "gateway", "call", method, "--params", json.dumps(params), "--url",
        f"ws://127.0.0.1:{port}", "--token", token, "--admin", "--json", "--timeout", "60000"),
        env=env, cwd=home, text=True, capture_output=True, timeout=100)
    if result.returncode:
        raise RuntimeError(f"{method} failed ({result.returncode}): {(result.stderr + result.stdout)[-2400:]}")
    return json.loads(result.stdout)


def stop(prefix=None):
    global active
    if active is None:
        return
    process, log = active
    if windows and prefix is not None and process.poll() is None:
        owner = json.loads((state / "tmp" / "openclaw" / "gateway.state.lock").read_text(encoding="utf-8"))
        assert owner["role"] == "gateway" and owner["port"] == port, owner
        target = {key: owner[key] for key in ("pid", "ownerId", "port")}
        scheduled = rpc(prefix, "gateway.stop.request", {"target": target})
        assert scheduled["status"] == "scheduled" and scheduled["pid"] == target["pid"], scheduled
        process.wait(120)
        assert process.returncode == 0, process.returncode
    if process.poll() is None:
        if windows:
            subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"], check=False, capture_output=True)
        else:
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(30)
        except subprocess.TimeoutExpired:
            if windows:
                process.kill()
            else:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait(10)
    log.close()
    active = None


def start(prefix, ordinal):
    global active
    log_path = output / f"{ordinal}-{prefix}-gateway.log"
    log = log_path.open("w", encoding="utf-8")
    kwargs = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if windows else {"start_new_session": True}
    process = subprocess.Popen(cli(prefix, "gateway", "run", "--port", str(port), "--bind", "loopback",
        "--allow-unconfigured"), env=env, cwd=home, stdout=log, stderr=subprocess.STDOUT, **kwargs)
    active = process, log
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"{prefix} exited {process.returncode}: {log_path.read_text(encoding='utf-8', errors='replace')[-3200:]}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/readyz", timeout=2) as reply:
                if reply.status == 200:
                    return
        except OSError:
            pass
        time.sleep(0.5)
    raise RuntimeError(f"{prefix} readiness timed out: {log_path.read_text(encoding='utf-8', errors='replace')[-3200:]}")


def identity(filename):
    seen = filename.stat()
    return seen.st_dev, seen.st_ino


def access(directory):
    if not windows:
        seen = directory.stat()
        return seen.st_uid, seen.st_gid, seen.st_mode & 0o7777
    command = (
        "$ErrorActionPreference='Stop';"
        "$sections=[Security.AccessControl.AccessControlSections]'Access,Owner,Group';"
        "$policy=[IO.Directory]::GetAccessControl($env:PROOF_DIRECTORY,$sections);"
        "$policy.GetSecurityDescriptorSddlForm($sections)"
    )
    return subprocess.check_output(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
        env={**os.environ, "PROOF_DIRECTORY": str(directory)}, text=True).strip()


try:
    start("stable", "01")
    step("stableGatewayReady")
    rpc("stable", "sessions.create", {"key": session, "agentId": "main"})
    baseline = rpc("stable", "sessions.files.get", {"sessionKey": session, "path": shared.name})
    assert baseline["file"]["content"] == "shared retained\n", baseline
    step("stableFilesRead")
    before = identity(shared)
    before_root, before_nested = access(sandbox), access(nested)
    stop("stable")
    start("candidate", "02")
    step("candidateGatewayReady")
    actual = rpc("candidate", "sessions.files.get", {"sessionKey": session, "path": shared.name})
    assert actual["file"]["content"] == "shared retained\n", actual
    target = sandbox / "shared-a4d26868"
    assert identity(target / shared.name) == before
    assert not shared.exists()
    if link is not None:
        published = target / link.name
        assert published.is_symlink()
        assert published.read_bytes() == b"shared retained\n"
        assert not link.is_symlink()
        step("hashLikeTargetLinkPreserved")
    else:
        step("hostLacksSymlinkCreationPrivilege")
    assert access(target) == before_root, (access(target), before_root)
    assert access(target / "nested") == before_nested, (access(target / "nested"), before_nested)
    nested_file = rpc("candidate", "sessions.files.get", {"sessionKey": session, "path": "nested/legacy.txt"})
    assert nested_file["file"]["content"] == "nested retained\n", nested_file
    listing = rpc("candidate", "sessions.files.list", {"sessionKey": session})
    assert managed.name not in json.dumps(listing)
    assert not (target / managed.name).exists()
    assert (managed / "private.txt").read_text(encoding="utf-8") == "private retained\n"
    step("migratedFilesIdentityPermissionsAndPrivateExclusion")
    stop("candidate")
    start("candidate", "03")
    reopened = rpc("candidate", "sessions.files.get", {"sessionKey": session, "path": shared.name})
    assert reopened["file"]["content"] == "shared retained\n", reopened
    assert identity(target / shared.name) == before
    status = rpc("candidate", "status", {}).get("sandboxWorkspacePreparation")
    assert status is None or (status["state"] == "completed" and status["remaining"] == 0), status
    step("restartReopenedCompletedWorkspace")
finally:
    stop()
