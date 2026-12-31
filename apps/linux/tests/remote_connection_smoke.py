#!/usr/bin/env python3
"""Prove saved SecretRef reconnect and rotation in the real Linux native app.

Run an unbundled binary as a non-root user, with the WebKit sandbox enabled:
  xvfb-run -a -s '-screen 0 1280x1024x24' dbus-run-session -- \
    /usr/bin/python3 apps/linux/tests/remote_connection_smoke.py BINARY \
    --artifacts-dir ARTIFACTS --label after --source file --credential token

Repeat with --source env --credential password for the other provider.
The label only identifies the report. Both launches must pass every check.

Runtime packages: python3-gi, gir1.2-atspi-2.0, at-spi2-core, libatk-adaptor,
xvfb, xauth, dbus-x11, imagemagick, fonts-dejavu-core, plus the app's GTK/WebKit
runtime dependencies. No CLI, Gateway installation, or Python dependencies
outside the existing first_run.py system packages are required.

The loopback fixture checks the native operator's connect request on each
launch. WebKit independently reports the dashboard marker and destination.
This covers saved reconnect against a synthetic Gateway, including provider
rotation and config preservation across two launches.
Only fixed outcome facts and native screenshots leave the temporary HOME.
"""

import argparse
import hashlib
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time


ENV_CREDENTIAL = "OPENCLAW_SMOKE_REMOTE_CREDENTIAL"
FIXTURE_PATH = "/fixture/"
STARTUP_TIMEOUT = 15
CHECK_LABELS = {
    "bootstrap_received": "Native dashboard bridge installed",
    "credential_matches": "Native connection used the current credential",
    "gateway_matches": "Saved Gateway destination retained",
    "url_has_no_credentials": "Dashboard URL has no credentials",
    "reference_retained": "Saved SecretRef retained",
    "resolved_bytes_absent": "No resolved credential bytes in config",
    "config_unchanged": "Saved configuration unchanged",
}

# A first page can load before native sign-in. Never forward the bootstrap
# object: an already accepted connection can include legacy auth fields.
PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>OpenClaw - synthetic reconnect fixture</title>
<style>
body { margin: 0; background: #f6f7f8; color: #202326;
       font: 18px sans-serif; }
main { max-width: 900px; margin: 48px auto; padding: 0 32px; }
h1 { font-size: 30px; margin-bottom: 8px; }
h2 { font-size: 24px; overflow-wrap: anywhere; }
p { color: #53585c; line-height: 1.5; }
li { margin: 14px 0; }
.pass { color: #176b3e; } .fail { color: #ab2028; }
</style></head><body><main>
<h1>OpenClaw</h1>
<p>Synthetic Gateway fixture | Native WebKit | __FIXTURE_LABEL__</p>
<h2 id="outcome">Waiting for native saved reconnect</h2>
<ul id="checks"></ul>
<p>Native connection and dashboard. No real Gateway or account is in use.</p>
</main><script>
(async () => {
  const heading = document.getElementById("outcome");
  try {
    const auth = window.__OPENCLAW_NATIVE_CONTROL_AUTH__;
    delete window.__OPENCLAW_NATIVE_CONTROL_AUTH__;
    const response = await fetch("/fixture/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        page: __PAGE__,
        nativeConnectAuth: auth?.nativeConnectAuth === true &&
          typeof window.OpenClawNativeGatewayAuth?.postMessage === "function",
        gatewayMatches: auth?.gatewayUrl === __GATEWAY_URL__,
        phase: __PHASE__,
        cleanUrl: location.search === "" && location.hash === ""
      })
    });
    if (!response.ok) throw new Error();
    const result = await response.json();
    for (const [key, label] of Object.entries(__CHECK_LABELS__)) {
      if (!(key in result.checks)) continue;
      const item = document.createElement("li");
      item.textContent = (result.checks[key] ? "PASS: " : "FAIL: ") + label;
      item.className = result.checks[key] ? "pass" : "fail";
      document.getElementById("checks").appendChild(item);
    }
    heading.textContent = result.heading;
    heading.className = result.passed ? "pass" : "fail";
  } catch {
    heading.textContent = "FAIL: fixture verification unavailable (page __PAGE__)";
    heading.className = "fail";
  }
})();
</script></body></html>
"""


class SmokeFailure(RuntimeError):
    """Only credential-free, fixed diagnostic messages belong in this error."""


def harness_sha256():
    """Hash the driver and imported fixture sources in a stable, path-independent order."""
    digest = hashlib.sha256()
    for name in (__name__, "quick_chat", "inline_browser", "gateway_switch", "window_chrome"):
        source = Path(sys.modules[name].__file__)
        digest.update(hashlib.sha256(source.read_bytes()).digest())
    return digest.hexdigest()


def saved_config(source, credential, gateway_url):
    provider = {"source": source}
    if source == "file":
        provider.update(path="~/.openclaw/reconnect-secret", mode="singleValue")
        reference_id = "value"
    else:
        provider["allowlist"] = [ENV_CREDENTIAL]
        reference_id = ENV_CREDENTIAL
    return {
        "secrets": {"providers": {"fixture": provider}},
        "gateway": {
            "mode": "remote",
            "remote": {
                "transport": "direct",
                "url": gateway_url,
                credential: {
                    "source": source,
                    "provider": "fixture",
                    "id": reference_id,
                },
            },
        },
    }


def config_checks(config_path, original, credential, values):
    try:
        raw = config_path.read_text()
        current = json.loads(raw)
    except (OSError, ValueError):
        return None
    expected_remote = original["gateway"]["remote"]
    gateway = current.get("gateway") if isinstance(current, dict) else None
    remote = gateway.get("remote") if isinstance(gateway, dict) else None
    return {
        "reference_retained": (
            isinstance(remote, dict) and remote.get(credential) == expected_remote[credential]
        ),
        "resolved_bytes_absent": all(value not in raw for value in values),
        "config_unchanged": current == original,
    }


def verify_reconnect(launch, payload, connected):
    checks = {
        "bootstrap_received": payload.get("nativeConnectAuth") is True,
        "gateway_matches": payload.get("gatewayMatches") is True,
        "url_has_no_credentials": payload.get("cleanUrl") is True,
    }
    saved = launch.config_checks()
    if connected is not None:
        checks["credential_matches"] = connected
    if connected is None:
        code = "NATIVE_STARTUP_TIMEOUT"
    elif saved is None:
        code = "SAVED_CONFIG_UNREADABLE"
    elif not connected:
        code = "NATIVE_AUTH_MISMATCH"
    elif not all(checks.values()):
        code = "DASHBOARD_MISMATCH"
    elif not saved["reference_retained"]:
        code = "SECRET_REF_REPLACED"
    elif not saved["resolved_bytes_absent"]:
        code = "RESOLVED_BYTES_PERSISTED"
    elif not saved["config_unchanged"]:
        code = "SAVED_CONFIG_CHANGED"
    else:
        code = "PASS"
    return {
        "phase": launch.phase,
        "passed": code == "PASS",
        "code": code,
        "checks": {**checks, **(saved or {})},
    }


class GatewayFixture(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), fixture_handler())
        self.gateway_url = f"ws://127.0.0.1:{self.server_port}{FIXTURE_PATH}"
        self.clients = set()
        self.lock = threading.Lock()
        self.launch = None

    def request(self, client, frame):
        launch = client.launch
        if launch is not self.launch:
            return None
        method = frame.get("method")
        if method == "connect":
            params = frame.get("params") or {}
            client.accepted = (
                params.get("role") == "operator"
                and params.get("auth") == {launch.credential: launch.values[-1]}
            )
            if not client.accepted:
                launch.finish_connection(client, False)
                return None
            client.refresh_requested = False
            return {
                "type": "hello-ok", "protocol": 4,
                "auth": {"method": launch.credential, "role": "operator", "scopes": ["operator.read"]},
                "features": {"methods": ["agents.list", "config.get", "chat.send"]},
            }
        if not client.accepted:
            return None
        if method == "agents.list":
            return {
                "defaultId": "main", "mainKey": "main", "scope": "per-sender",
                "agents": [{"id": "main"}],
            }
        if method == "config.get":
            # The native driver processes config changes only after installing
            # the session. A startup request alone can precede a lost reply.
            if client.refresh_requested:
                launch.finish_connection(client, True)
            else:
                client.refresh_requested = True
                client.send_json({"type": "event", "event": "config.changed", "payload": {}})
            return {"config": {}}
        return None

    def handle_error(self, _request, _client_address):
        # Never log request contents. Missing proof still hits the deadline.
        pass


class ReconnectLaunch:
    """Keep the same endpoint, but never share results between launches."""

    def __init__(self, config_path, original, credential, values, phase, label):
        self.phase = phase
        self.config_path = config_path
        self.original = original
        self.credential = credential
        self.values = values[:]
        self.ready_client = None
        self.matched = None
        self.lock = threading.Condition()
        self.page_number = 0
        self.page = PAGE.replace("__FIXTURE_LABEL__", label).replace(
            "__CHECK_LABELS__", json.dumps(CHECK_LABELS)
        ).replace(
            "__GATEWAY_URL__", json.dumps(original["gateway"]["remote"]["url"])
        ).replace("__PHASE__", json.dumps(phase)).encode()
        self.result = None
        self.result_client = None
        self.first_failure = None

    def next_page(self):
        with self.lock:
            self.page_number += 1
            self.result = None
            self.result_client = None
            self.lock.notify_all()
            return self.page.replace(b"__PAGE__", str(self.page_number).encode())

    def verify_page(self, payload, connected):
        outcome = verify_reconnect(self, payload, connected)
        if self.result:
            page_code = self.result.get("page_code", self.result["code"])
            if page_code != "PASS" or (outcome["passed"] and self.result_client is self.ready_client):
                return self.result
        first = self.first_failure
        if first:
            origin = f"page {first['page']}" if "page" in first else "native sign-in"
            label = f"FAIL: {first['code']} at {origin}"
            if outcome["code"] != first["code"]:
                label += f". Current check {outcome['code']}"
            outcome.update(
                first_failure=first, page_code=outcome["code"], code=first["code"], passed=False,
            )
        else:
            label = f"PASS: {self.phase} reconnect" if outcome["passed"] else f"FAIL: {outcome['code']}"
        self.result_client = self.ready_client
        self.result = {
            **outcome, "page": self.page_number,
            "heading": f"{label} (page {self.page_number})",
        }
        if not first and not outcome["passed"]:
            self.first_failure = self.result
        return self.result

    def config_checks(self):
        return config_checks(self.config_path, self.original, self.credential, self.values)

    def wait_for_connection(self, page, timeout):
        self.lock.wait_for(lambda: self.matched is not None or page != self.page_number, timeout)

    def finish_connection(self, client, matched):
        with self.lock:
            if self.matched is not False:
                self.ready_client = client if matched else None
                self.matched = matched
                if not matched and not self.first_failure:
                    self.first_failure = {
                        "phase": self.phase, "passed": False, "code": "NATIVE_AUTH_MISMATCH",
                        "checks": {"credential_matches": False},
                    }
                self.lock.notify_all()

    def disconnect(self, client):
        with self.lock:
            if self.ready_client is client:
                self.ready_client = None
                self.matched = None


def fixture_handler():
    from quick_chat import QuickChatHandler

    class FixtureHandler(QuickChatHandler):
        def setup(self):
            super().setup()
            self.launch = self.server.launch
            self.accepted = False

        def do_GET(self):
            if self.launch is None:
                self.reply(410)
            elif self.path == FIXTURE_PATH and self.headers.get("Upgrade", "").lower() == "websocket":
                try:
                    super().do_GET()
                finally:
                    self.launch.disconnect(self)
            elif self.path == FIXTURE_PATH:
                self.reply(200, self.launch.next_page(), "text/html; charset=utf-8")
            elif self.path == "/favicon.ico":
                self.reply(204)
            else:
                self.reply(404)

        def do_POST(self):
            if self.path != "/fixture/verify":
                self.reply(404)
                return
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 8192:
                self.reply(400)
                return
            payload = json.loads(self.rfile.read(length))
            launch = self.launch
            if launch is None or payload.get("phase") != launch.phase:
                self.reply(400)
                return
            result = None
            with launch.lock:
                launch.wait_for_connection(payload.get("page"), STARTUP_TIMEOUT)
                if launch is self.server.launch and payload.get("page") == launch.page_number:
                    result = launch.verify_page(payload, launch.matched)
            if result is None:
                self.reply(410)
                return
            self.reply(200, json.dumps(result).encode(), "application/json")

    return FixtureHandler


def wait_heading(app, launch, Atspi, GLib, deadline):
    while time.monotonic() < deadline:
        if app.poll() is not None:
            raise SmokeFailure("Native app exited before fixture proof was visible")
        with launch.lock:
            result = launch.result
            page = launch.page_number
        try:
            desktop = Atspi.get_desktop(0)
            for index in range(desktop.get_child_count()):
                owner = desktop.get_child_at_index(index)
                if owner is None or owner.get_process_id() != app.pid:
                    continue
                pending = [owner]
                visited = 0
                while pending:
                    node = pending.pop()
                    if node is None:
                        continue
                    visited += 1
                    if visited > 500:
                        raise SmokeFailure("Native accessibility tree exceeded 500 nodes")
                    if node.get_localized_role_name() == "heading":
                        name = node.get_name()
                        states = node.get_state_set()
                        if states.contains(Atspi.StateType.VISIBLE) and states.contains(Atspi.StateType.SHOWING):
                            if name == f"FAIL: fixture verification unavailable (page {page})":
                                remaining = max(0, deadline - time.monotonic())
                                with launch.lock:
                                    launch.wait_for_connection(page, min(STARTUP_TIMEOUT, remaining))
                                    if page == launch.page_number:
                                        raise SmokeFailure("Dashboard verification request failed")
                            if result and name == result["heading"]:
                                with launch.lock:
                                    if result is launch.result and (
                                        not result["passed"] or launch.result_client is launch.ready_client
                                    ):
                                        return result
                    pending.extend(
                        node.get_child_at_index(child)
                        for child in range(node.get_child_count())
                    )
        except GLib.Error:
            # WebKit replaces the initial setup view during saved reconnect.
            pass
        time.sleep(0.1)
    raise SmokeFailure("Timed out waiting for the current dashboard to verify")


def capture(screenshot):
    started = time.monotonic()
    while True:
        subprocess.run(
            ["/usr/bin/import", "-window", "root", str(screenshot)],
            check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        colors = int(subprocess.check_output(
            ["/usr/bin/identify", "-format", "%k", str(screenshot)],
            text=True, timeout=10, stderr=subprocess.DEVNULL,
        ))
        elapsed = time.monotonic() - started
        # AT-SPI may observe the new view before WebKit paints it.
        if elapsed >= 1 and colors > 2:
            return
        if elapsed >= 5:
            raise SmokeFailure("Native fixture window remained blank during capture")
        time.sleep(0.1)


def stop_app(app):
    if app.poll() is None:
        app.terminate()
    try:
        app.wait(timeout=5)
    except subprocess.TimeoutExpired:
        app.kill()
        app.wait(timeout=5)


def drive(binary, source, credential, label, artifacts):
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, GLib
    except (ImportError, ValueError) as error:
        raise SmokeFailure("Install python3-gi and gir1.2-atspi-2.0") from error
    Atspi.set_timeout(1000, 1000)
    desktop = Atspi.get_desktop(0)
    if desktop is None or desktop.get_child_count():
        raise SmokeFailure("AT-SPI needs an empty private accessibility session")

    fixture = GatewayFixture()
    server = threading.Thread(target=fixture.serve_forever, daemon=True)
    server.start()
    config_path = Path.home() / ".openclaw/openclaw.json"
    config_path.parent.mkdir(mode=0o700)
    original = saved_config(source, credential, fixture.gateway_url)
    config_path.write_text(json.dumps(original))
    config_path.chmod(0o600)
    values = []
    stem = f"{label}-{source}-{credential}"
    with binary.open("rb") as stream:
        binary_hash = hashlib.file_digest(stream, "sha256").hexdigest()
    report = {
        "label": label, "source": source, "credential": credential,
        "binary_sha256": binary_hash,
        "harness_sha256": harness_sha256(),
        "boundary": "native-connect-and-dashboard",
        "real_gateway_websocket": False,
        "passed": False,
        "phases": [],
    }
    latest = None
    try:
        for phase in ("initial", "rotated"):
            # Keep HOME, config and WebKit data across launches. Only the
            # provider value changes, so a persisted literal fails rotation.
            values.append(secrets.token_urlsafe(32))
            env = os.environ.copy()
            if source == "file":
                secret_path = config_path.parent / "reconnect-secret"
                secret_path.write_text(values[-1] + "\n")
                secret_path.chmod(0o600)
            else:
                env[ENV_CREDENTIAL] = values[-1]
            launch = ReconnectLaunch(
                config_path, original, credential, values, phase,
                f"{label.upper()} | {source.upper()} {credential.upper()} | {phase.upper()}",
            )
            fixture.launch = launch
            app = subprocess.Popen(
                [str(binary)], env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            captured = None
            try:
                deadline = time.monotonic() + 30
                image = Path.home() / "reconnect.png"
                while True:
                    result = wait_heading(app, launch, Atspi, GLib, deadline)
                    capture(image)
                    if result is wait_heading(app, launch, Atspi, GLib, deadline):
                        captured = result.copy()
                        break
            except (OSError, subprocess.SubprocessError, ValueError) as error:
                raise SmokeFailure("Native screenshot capture failed") from error
            finally:
                try:
                    stop_app(app)
                finally:
                    with launch.lock:
                        fixture.launch = None
                        latest = launch.result
                        # A second socket can be rejected while the first
                        # connection's passing page is still on screen.
                        if launch.first_failure and (latest is None or latest["passed"]):
                            latest = launch.first_failure
                            captured = None
                        if captured and captured["page"] != launch.page_number:
                            captured = None
                    if captured is not None:
                        if result is not latest:
                            captured["after_capture"] = latest
                        report["phases"].append(captured)
                    elif latest and not latest["passed"]:
                        report["phases"].append(latest)
            if captured is None:
                if latest and "page" not in latest:
                    raise SmokeFailure(latest["code"])
                raise SmokeFailure("Dashboard changed after capture. Run the check again.")
            screenshot = f"{stem}-{phase}-{'passed' if captured['passed'] else 'failed'}.png"
            try:
                shutil.copyfile(image, artifacts / screenshot)
            except OSError as error:
                raise SmokeFailure("Cannot save the screenshot. Check the artifact directory.") from error
            captured["screenshot"] = screenshot
            final = launch.config_checks()
            if final is None:
                raise SmokeFailure("Cannot read saved config after native shutdown")
            captured["config_after_shutdown"] = final
            if not all(final.values()):
                raise SmokeFailure("Saved config failed verification after native shutdown")
            if not latest["passed"]:
                raise SmokeFailure(latest["code"])
        report["passed"] = True
    except SmokeFailure as error:
        primary = latest["code"] if latest and not latest["passed"] else str(error)
        report["failure"] = primary
        if primary != str(error):
            report["secondary_failure"] = str(error)
            raise SmokeFailure(primary) from error
        raise
    finally:
        try:
            (artifacts / f"{stem}.json").write_text(json.dumps(report, indent=2) + "\n")
        except OSError as error:
            message = "Cannot save the reconnect report. Check the artifact directory."
            report["passed"] = False
            if "failure" not in report:
                report["failure"] = message
                raise SmokeFailure(message) from error
            report["report_error"] = message
            print(message, file=sys.stderr)
        finally:
            fixture.shutdown()
            fixture.server_close()
            server.join(timeout=5)
            Atspi.exit()
            print(json.dumps(report), flush=True)
    print("PASS: native saved reconnect retains SecretRef and follows rotation", flush=True)


def interrupted(signum, _frame):
    raise SmokeFailure(f"Native reconnect smoke interrupted by signal {signum}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--source", choices=("file", "env"), default="file")
    parser.add_argument("--credential", choices=("token", "password"), default="token")
    parser.add_argument("--label", choices=("before", "after"), default="after")
    parser.add_argument("--artifacts-dir", type=Path, required=True)
    parser.add_argument("--driver", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if sys.platform != "linux" or os.geteuid() == 0:
        parser.error("Run on Linux as a non-root user; keep the WebKit sandbox enabled")
    if not all(os.environ.get(key) for key in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS")):
        parser.error("Run inside xvfb-run and a private dbus-run-session")
    binary = args.binary.resolve(strict=True)
    if not os.access(binary, os.X_OK):
        parser.error("The native app binary must be executable")
    if shutil.which("openclaw", path="/usr/bin:/bin"):
        parser.error("The minimal system PATH must not contain an OpenClaw CLI")
    if not all(os.access(f"/usr/bin/{tool}", os.X_OK) for tool in ("import", "identify")):
        parser.error("Screenshot capture requires ImageMagick's import and identify")
    artifacts = args.artifacts_dir.resolve()
    artifacts.mkdir(parents=True, exist_ok=True)
    if args.driver:
        drive(binary, args.source, args.credential, args.label, artifacts)
        return

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, interrupted)
    with tempfile.TemporaryDirectory(prefix="openclaw-reconnect-") as directory:
        root = Path(directory)
        # Match first_run.py: inherit only private display/bus handles, not
        # operator credentials, CLI overrides or WebKit sandbox bypass flags.
        env = {
            key: os.environ[key]
            for key in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY")
            if key in os.environ
        }
        env.update(
            HOME=str(root), PATH="/usr/bin:/bin", LANG="C.UTF-8", LC_ALL="C.UTF-8",
            GDK_BACKEND="x11", XDG_SESSION_TYPE="x11", GTK_MODULES="atk-bridge",
            NO_AT_BRIDGE="0",
        )
        for variable, relative in (
            ("XDG_CONFIG_HOME", ".config"),
            ("XDG_CACHE_HOME", ".cache"),
            ("XDG_DATA_HOME", ".local/share"),
            ("XDG_STATE_HOME", ".local/state"),
            ("XDG_RUNTIME_DIR", "runtime"),
            ("TMPDIR", "tmp"),
        ):
            path = root / relative
            path.mkdir(mode=0o700, parents=True)
            env[variable] = str(path)
        command = [
            sys.executable, "-B", "-X", f"pycache_prefix={root}/pycache",
            str(Path(__file__).resolve()), str(binary), "--driver",
            "--source", args.source, "--credential", args.credential,
            "--label", args.label, "--artifacts-dir", str(artifacts),
        ]
        # Keep the deadline outside GI: a blocked AT-SPI call cannot delay
        # cleanup of this worker and its native children in their owned group.
        worker = subprocess.Popen(
            command, cwd=root, env=env, stdin=subprocess.DEVNULL, start_new_session=True,
        )
        try:
            try:
                code = worker.wait(timeout=150)
            except subprocess.TimeoutExpired as error:
                raise SmokeFailure("Native reconnect driver exceeded 150 seconds") from error
            if code == 1:
                sys.exit(code)
            if code:
                raise SmokeFailure(f"Native reconnect driver exited with {code}")
        finally:
            try:
                os.killpg(worker.pid, signal.SIGTERM)
                worker.wait(timeout=5)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                pass
            finally:
                try:
                    os.killpg(worker.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                worker.wait(timeout=5)


if __name__ == "__main__":
    try:
        main()
    except SmokeFailure as error:
        print(f"FAIL: {error}", file=sys.stderr)
        sys.exit(1)
    except Exception as error:
        # Never export native logs, raw HTTP payloads, config, or private paths.
        print(f"FAIL: reconnect harness infrastructure error ({type(error).__name__})", file=sys.stderr)
        sys.exit(1)
