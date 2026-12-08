import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone

REGISTRY = "https://registry.npmjs.org"
BASELINE = "2026.11.13"
TOKEN = "installed-beta-fixture"
REPO = Path(__file__).resolve().parents[4]
NODE = shutil.which("node")
RESULTS = []
OUTPUT = None
ROOT = None
LOG_INDEX = 0


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def emit(check, **details):
    row = {"check": check, "status": "pass", **details}
    RESULTS.append(row)
    print(json.dumps(row, sort_keys=True), flush=True)


def stop(process):
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(12)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(5)


def run(argv, env, label, timeout=60, stdin=None):
    global LOG_INDEX
    LOG_INDEX += 1
    with subprocess.Popen([str(arg) for arg in argv],
                          cwd=Path(env["HOME"]).parent if "HOME" in env else ROOT, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, start_new_session=True) as process:
        try:
            stdout, stderr = process.communicate(stdin, timeout=timeout)
        except subprocess.TimeoutExpired:
            stop(process)
            stdout, stderr = process.communicate()
            raise RuntimeError(f"{label} timed out after {timeout}s\n{stderr[-4000:]}")
        finally:
            stop(process)
        (OUTPUT / f"{LOG_INDEX:02d}-{label}.log").write_text(stdout + "\nSTDERR\n" + stderr)
        require(process.returncode == 0, f"{label}: exit {process.returncode}\n{stdout[-4000:]}\n{stderr[-4000:]}")
        return stdout.strip()


def install(version):
    fixture = ROOT / version
    home = fixture / "home"
    workspace = fixture / "workspace"
    temp = fixture / "temp"
    for directory in (home, workspace, temp):
        directory.mkdir(parents=True, mode=0o700)
    prefix = home / ".npm-global"
    env = {
        "PATH": str(prefix / "bin") + os.pathsep + os.environ["PATH"],
        "HOME": str(home), "TMPDIR": str(temp), "TMP": str(temp), "TEMP": str(temp),
        "npm_config_registry": REGISTRY, "npm_config_userconfig": "/dev/null",
        "npm_config_globalconfig": str(fixture / "global.npmrc"),
        "npm_config_prefix": str(prefix), "npm_config_cache": str(ROOT / "npm-cache"),
        "npm_config_audit": "false", "npm_config_fund": "false",
        "OPENCLAW_DISABLE_BONJOUR": "1", "CI": "true", "NO_COLOR": "1",
    }
    npm = [str(Path(NODE).parent / "npm"), "--registry", REGISTRY, "--fetch-retries=1"]
    dist = json.loads(run(npm + ["view", f"openclaw@{version}", "dist", "--json"], env, "npm-metadata"))
    require(dist["integrity"].startswith("sha512-") and
            dist["tarball"] == f"{REGISTRY}/openclaw/-/openclaw-{version}.tgz", "Unexpected npm archive metadata")
    run(npm + ["install", "--global", f"openclaw@{version}"], env, "npm-install", timeout=600)
    run(npm + ["pack", f"openclaw@{version}", "--min-release-age=0", "--prefer-offline", "--pack-destination", str(fixture)],
        env, "npm-archive", timeout=120)
    archive = fixture / f"openclaw-{version}.tgz"
    with archive.open("rb") as stream:
        integrity = "sha512-" + base64.b64encode(hashlib.file_digest(stream, "sha512").digest()).decode()
    require(integrity == dist["integrity"], "npm archive integrity mismatch")
    archive.unlink()
    package = prefix / "lib/node_modules/openclaw"
    require(json.loads((package / "package.json").read_text())["version"] == version, "Installed manifest version mismatch")
    cli = [str(prefix / "bin/openclaw")]
    verify_version(cli, env, version)
    emit("install", version=version, integrity=integrity, tarball=dist["tarball"])
    return fixture, env, cli, prefix


def verify_version(cli, env, version):
    observed = run(cli + ["--version"], env, "cli-version")
    require(re.search(r"(?<![\w.-])" + re.escape(version) + r"(?![\w.-])", observed),
            f"Expected CLI {version}, observed {observed}")


def configure(fixture, env, cli):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    env["OPENCLAW_GATEWAY_TOKEN"] = TOKEN
    for key, value in (
        ("gateway", {"mode": "local", "bind": "loopback", "port": port,
                     "auth": {"mode": "token", "token": TOKEN}}),
        ("agents.defaults.workspace", str(fixture / "workspace")),
        ("update.checkOnStart", False),
    ):
        run(cli + ["config", "set", key, json.dumps(value), "--strict-json"], env, "configure-" + key)
    return port


@contextmanager
def gateway(env, cli, port, label):
    import urllib.request
    with (OUTPUT / (label + ".log")).open("w") as log:
        process = subprocess.Popen(cli + ["gateway", "run", "--port", str(port), "--bind", "loopback"],
                                   cwd=Path(env["HOME"]).parent / "workspace", env=env, stdout=log, stderr=subprocess.STDOUT,
                                   start_new_session=True)
        try:
            deadline = time.monotonic() + 150
            while time.monotonic() < deadline:
                require(process.poll() is None, f"{label}: Gateway exited {process.returncode}")
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/readyz", timeout=1) as response:
                        if response.status == 200 and json.load(response).get("ready") is True:
                            break
                except OSError:
                    pass
                time.sleep(0.25)
            else:
                raise RuntimeError(f"{label}: Gateway did not become ready")
            yield
        finally:
            stop(process)


def serving(env, cli, port, version):
    url = f"ws://127.0.0.1:{port}"
    probe = json.loads(run(cli + ["gateway", "probe", "--url", url, "--token", TOKEN, "--json"], env, "serving"))
    target = next((row for row in probe["targets"] if row["url"] == url), {})
    server = target.get("server", {})
    require(target.get("connect", {}).get("ok") and server.get("version") == version and server.get("buildId"),
            f"Expected serving package {version}, observed {server}")
    return server


def integrity(env, label):
    databases = sorted(Path(env["HOME"]).joinpath(".openclaw").rglob("*.sqlite"))
    require(databases, "Gateway did not create any SQLite databases")
    source = """
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
for (const file of process.argv.slice(1)) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok'], file); }
  finally { db.close(); }
}
"""
    run([NODE, "--input-type=module", "-e", source, *databases], env, label + "-integrity")
    emit(label + "-integrity", databases=len(databases))


def probes(env, cli, prefix):
    home = ROOT / "resolver-home"
    token = home / ".openclaw/credentials/onepassword/service-account-token"
    token.parent.mkdir(parents=True, mode=0o700)
    token.write_text("synthetic-qa-token")
    token.chmod(0o600)
    identifier = "op://qa/item/password"
    result = run([NODE, prefix / "lib/node_modules/openclaw/dist/extensions/onepassword/onepassword-secret-ref-resolver.js"],
                 {"HOME": str(home), "CLAW_1PASSWORD_OP": "/usr/bin/printf"}, "npm-prefix-resolver",
                 stdin=json.dumps({"protocolVersion": 1, "ids": [identifier]}))
    require(json.loads(result) == {"protocolVersion": 1, "values": {identifier: "read"}, "errors": {}},
            "npm-prefix SecretRef result mismatch")
    run([NODE, REPO / "scripts/check-managed-onepassword-resolver.mjs", prefix], env, "managed-resolver")
    emit("resolver", npm_prefix="pass", managed="pass")
    run([NODE, "--experimental-import-meta-resolve", REPO / "scripts/check-installed-bonjour.mjs",
         prefix / "lib/node_modules/openclaw/dist"], env, "bonjour")
    emit("bonjour")
    run(["bash", REPO / "scripts/e2e/cron-script-child-outlives-job.sh", cli[0]],
        {"PATH": env["PATH"], "TMPDIR": env["TMPDIR"]}, "cron-child", timeout=200)
    emit("cron-background-child")


def upgrade(version, build):
    fixture, env, cli, _ = install(BASELINE)
    port = configure(fixture, env, cli)
    marker = fixture / "workspace/retained.txt"
    marker.write_text("installed-beta retained workspace\n")
    script = fixture / "workspace/retained.js"
    script.write_text('return {state:{betaCheck:"retained"}};\n')
    with gateway(env, cli, port, "baseline-gateway"):
        serving(env, cli, port, BASELINE)
        job = json.loads(run(cli + ["cron", "add", "--name", "prior-state", "--every", "1h", "--disabled",
                                  "--session", "main", "--script", str(script), "--json"], env, "cron-add"))["id"]
        run(cli + ["cron", "run", job, "--timeout", "30000"], env, "cron-run")
        history = ["cron", "runs", "--id", job, "--json"]
        for _ in range(24):
            before = json.loads(run(cli + history, env, "cron-before")).get("entries", [])
            if before:
                break
            time.sleep(0.25)
        require(before and before[0]["status"] == "ok" and isinstance(before[0].get("runAtMs"), (int, float)),
                "Baseline did not retain successful cron history")
    integrity(env, "baseline")
    update = json.loads(run(cli + ["update", "--tag", version, "--yes", "--no-restart", "--timeout", "420", "--json"],
                            env, "old-updater", timeout=450))
    require(update.get("status") in ("ok", "running"), f"Updater did not accept the upgrade: {update.get('status')}")
    with gateway(env, cli, port, "upgraded-gateway"):
        verify_version(cli, env, version)
        server = serving(env, cli, port, version)
        require(server["buildId"] == build, "Fresh and upgraded Gateways serve different builds")
        after = json.loads(run(cli + history, env, "cron-after")).get("entries", [])
        require(any(row["status"] == "ok" and row.get("runAtMs") == before[0]["runAtMs"] for row in after),
                "Upgraded Gateway lost cron history")
        jobs = json.loads(run(cli + ["cron", "list", "--all", "--json"], env, "cron-list"))["jobs"]
        require(any(row["id"] == job and row["name"] == "prior-state" and row["enabled"] is False for row in jobs),
                "Upgraded Gateway lost the disabled cron definition")
        require(marker.read_text() == "installed-beta retained workspace\n", "Workspace marker changed")
        workspace = json.loads(run(cli + ["config", "get", "agents.defaults.workspace", "--json"], env, "retained-config"))
        require(workspace == str(fixture / "workspace"), "Configured workspace changed")
    integrity(env, "upgrade")
    emit("upgrade", baseline=BASELINE, version=version, server=server,
         retained=["config", "workspace file", "cron definition", "cron run history"])


def main():
    global ROOT, OUTPUT
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", default="beta")
    parser.add_argument("--output-dir", default=f".artifacts/qa-e2e/installed-beta-{int(time.time())}")
    args = parser.parse_args()
    require(os.uname().sysname == "Linux" and os.uname().machine == "x86_64" and os.getuid() != 0,
            "Use an unprivileged Linux x64 test machine")
    require(NODE and (Path(NODE).parent / "npm").is_file(), "The real updater needs npm beside Node")
    require(args.version == "beta" or re.fullmatch(r"20\d{2}\.\d+\.\d+(?:-beta\.\d+)?", args.version),
            "Use beta or an exact published version")
    OUTPUT = (REPO / args.output_dir).resolve()
    OUTPUT.relative_to(REPO)
    OUTPUT.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(not any(OUTPUT.iterdir()), "Evidence directory must be empty")
    summary = {"status": "fail", "selector": args.version, "results": RESULTS,
               "notVerified": ["native service restart", "live provider or vault access", "multicast discovery"]}
    try:
        with tempfile.TemporaryDirectory(prefix=".qa-installed-beta-", dir=Path.home()) as temporary:
            ROOT = Path(temporary)
            version = args.version
            if version == "beta":
                env = {"PATH": os.environ["PATH"], "HOME": temporary, "npm_config_userconfig": "/dev/null",
                       "npm_config_registry": REGISTRY, "npm_config_cache": str(ROOT / "npm-cache")}
                version = run([str(Path(NODE).parent / "npm"), "view", "openclaw@beta", "version"], env, "pin-beta")
            require(re.fullmatch(r"20\d{2}\.\d+\.\d+(?:-beta\.\d+)?", version), "Invalid resolved version")
            summary["version"] = version
            fixture, env, cli, prefix = install(version)
            require(not (Path(env["HOME"]) / ".openclaw/openclaw.json").exists(), "Fresh home contains app config")
            port = configure(fixture, env, cli)
            with gateway(env, cli, port, "fresh-gateway"):
                server = serving(env, cli, port, version)
            integrity(env, "fresh")
            emit("fresh", version=version, server=server)
            errors = []
            for label, action in (("probes", lambda: probes(env, cli, prefix)),
                                  ("upgrade", lambda: upgrade(version, server["buildId"]))):
                try:
                    action()
                except Exception as error:
                    errors.append(f"{label}: {error}")
                    emit(label, status="fail", error=str(error))
            require(not errors, "\n".join(errors))
            summary["status"] = "pass"
    except Exception as error:
        summary["status"] = "fail"
        summary["error"] = str(error)
        raise
    finally:
        summary["finishedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        (OUTPUT / "installed-beta.json").write_text(json.dumps(summary, indent=2) + "\n")
        print(f"Installed beta QA: {summary['status']} ({OUTPUT})", flush=True)


if __name__ == "__main__":
    main()
