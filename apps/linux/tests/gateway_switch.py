"""Native Gateway selection with real WebKit, menus and an isolated Secret Service.

first_run.py owns the private HOME and DBus session. Switching uses a synthetic
dashboard; onboarding renders the production setup card with fixed Gateway data.
"""

import hashlib
from itertools import product
import json
import mimetypes
import os
from pathlib import Path
import shutil
import subprocess
import time
from urllib.parse import parse_qs, urlsplit

from inline_browser import FixtureHandler, GatewayFixture
from window_chrome import WindowChromeFixture


DASHBOARD = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>__NAME__ · Gateway switch proof</title>
<style>
body{margin:0;background:#101319;color:#f4f5f7;font:16px system-ui,sans-serif}
header{height:52px;box-sizing:border-box;padding:14px 24px;background:#191e27}
main{padding:38px;max-width:850px}h1{font-size:30px;margin-bottom:12px}
p{color:#aab4c6;line-height:1.6}button{font:inherit;padding:10px 15px;margin:6px 8px 6px 0;
border-radius:8px;border:1px solid #3b465a;background:#242e3e;color:#f4f5f7}
#selection{color:#6ee7b7}#marker{display:block;color:#aab4c6;margin-top:20px}
</style><script>
window.dispatchEvent(new Event('openclaw:native-window-chrome-available'));
</script></head><body><header id="header">OPENCLAW · SYNTHETIC GATEWAY PROOF</header>
<main><h1>__NAME__</h1><p>Local fixture data. This dashboard exercises the real desktop
Gateway selection adapter and native windows.</p><p id="selection">Waiting for native Gateway selection…</p>
<div id="controls"></div><p id="marker">Independent dashboard state: 0</p>
<button id="advance">Advance dashboard state</button></main><script>
const instance = crypto.randomUUID();
// The Control UI keeps its device identity in origin storage. A saved Gateway
// dashboard must retain it across app restarts to stay paired.
const device = (() => {
  try {
    const stored = localStorage.getItem('openclaw-fixture-device');
    if (stored) return stored;
    localStorage.setItem('openclaw-fixture-device', instance);
    return instance;
  } catch { return null; }
})();
const page = __PAGE__;
let clicks = 0;
const send = message => window.webkit.messageHandlers.openclawGateways.postMessage(message);
const report = () => fetch('/fixture/report', {method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({page,instance,device,clicks,path:location.pathname,current:window.__OPENCLAW_NATIVE_GATEWAYS__?.currentId,
    tokenMatches:page==='secondary' ? window.__OPENCLAW_NATIVE_CONTROL_AUTH__?.token==='synthetic-gateway-token' : true})});
function render() {
  const state = window.__OPENCLAW_NATIVE_GATEWAYS__;
  if (!state) return;
  document.getElementById('selection').textContent = 'Selected: ' +
    (state.gateways.find(g => g.id === state.currentId)?.name ?? state.currentId);
  const controls = document.getElementById('controls');
  controls.replaceChildren();
  for (const gateway of state.gateways) {
    const button = document.createElement('button');
    button.textContent = 'Select ' + gateway.name;
    button.onclick = () => send({type:'select',id:gateway.id});
    controls.append(button);
  }
  void report();
}
document.getElementById('advance').onclick = () => {
  document.getElementById('marker').textContent = 'Independent dashboard state: ' + (++clicks);
  void report();
};
document.getElementById('header').onmousedown = () =>
  window.webkit.messageHandlers.openclawWindowDrag?.postMessage({type:'window-drag'});
window.addEventListener('openclaw:native-gateways-changed', render);
render();
</script></body></html>"""


class SwitchHandler(FixtureHandler):
    def do_GET(self):
        if self.headers.get("Upgrade"):
            self.server.websocket_paths.append(self.path)
            self.reply(501)
        elif self.path in ("/fixture/", "/secondary/"):
            page = "primary" if self.path == "/fixture/" else "secondary"
            self.server.loads[page] += 1
            body = DASHBOARD.replace("__NAME__", "Primary Gateway" if page == "primary" else "Studio Gateway")
            self.reply(200, body.replace("__PAGE__", json.dumps(page)).encode(), "text/html; charset=utf-8")
        else:
            self.reply(404)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        if self.path != "/fixture/report" or not 0 < length < 4096:
            self.reply(400)
            return
        payload = json.loads(self.rfile.read(length))
        self.server.reports[payload["instance"]] = payload
        self.reply(200, b"{}", "application/json")


def stop_private_vault(vault):
    if vault is not None and vault.poll() is None:
        vault.terminate()
        vault.wait(timeout=5)


def start_private_vault(chrome):
    from gi.repository import Gio, GLib

    vault = subprocess.Popen(
        ["gnome-keyring-daemon", "--foreground", "--unlock", "--components=secrets"],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        vault.stdin.write(b"synthetic-private-vault\n")
        vault.stdin.close()
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        chrome.until(lambda: bus.call_sync(
            "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
            "NameHasOwner", GLib.Variant("(s)", ("org.freedesktop.secrets",)), None,
            Gio.DBusCallFlags.NONE, 1000, None,
        ).unpack()[0], "the isolated credential vault")
    except BaseException:
        stop_private_vault(vault)
        raise
    return vault


class DesktopLinks:
    """Exercise startup against one private desktop and the real native binary."""

    mime = "x-scheme-handler/openclaw"
    failed_query = (
        b'#!/bin/sh\nif [ "$1" = query ]; then echo "missing backend" >&2; exit 3; fi\n'
        b'touch "$HOME/installed/default-write"\nexit 1\n'
    )

    def __init__(self, chrome, binary, restart):
        from gi.repository import Gio, GLib

        self.chrome = chrome
        self.binary = binary
        self.restart = restart
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.context = GLib.MainContext.new()
        self.applications = Path(os.environ["XDG_DATA_HOME"]) / "applications"
        self.generated = self.applications / f"{binary.name}-handler.desktop"
        self.preferences = Path(os.environ["XDG_CONFIG_HOME"]) / "mimeapps.list"
        self.single_default = f"[Default Applications]\n{self.mime}={self.generated.name};\n".encode()
        self.cache = self.applications / "mimeinfo.cache"
        self.installed = Path.home() / "installed"
        self.launcher = self.installed / "applications" / "OpenClaw.desktop"
        self.previous = Path.home() / "Previous install" / binary.name
        # Tauri quoted Exec and omitted the trailing MIME delimiter.
        self.legacy_entry = (
            f'[Desktop Entry]\nType=Application\nName=OpenClaw\nExec="{self.previous}" %u\n'
            f"Terminal=false\nMimeType={self.mime}\nNoDisplay=true\n"
        )
        self.expect_current_handler()
        if self.preferences.exists() or self.chrome.command("xdg-mime", "query", "default", self.mime) != self.generated.name:
            raise RuntimeError("First launch should register links through the index alone")

    def install_package(self):
        self.launcher.parent.mkdir(parents=True)
        (self.installed / self.binary.name).symlink_to(self.binary)
        os.environ["PATH"] = f"{self.installed}:{os.environ['PATH']}"

    def write_launcher(self, command):
        self.launcher.write_text(
            f"[Desktop Entry]\nType=Application\nName=OpenClaw\nExec={command}\nMimeType={self.mime};\n"
        )

    def expect_handler(self, expected):
        # Use a fresh GIO process so the driver's app-info cache cannot hide a change.
        result = self.chrome.command("gio", "mime", self.mime).splitlines()[0]
        if not result.endswith(" " + expected):
            raise RuntimeError(f"Expected {expected} for openclaw://, got {result!r}")

    def expect_current_handler(self, executable=None, *, declaration=f"{mime};"):
        self.expect_handler(self.generated.name)
        executable = executable or self.binary
        commands = {f'Exec="{executable}" %u', f"Exec={executable} %u"}
        fields = self.generated.read_text().splitlines()
        if commands.isdisjoint(fields):
            raise RuntimeError("The link handler does not forward the URL to the current executable")
        if f"MimeType={declaration}" not in fields:
            raise RuntimeError("The handler advertised the wrong scheme to cacheless XDG")
        if (f"X-OpenClaw-Removed={self.mime}" in fields) != (not declaration):
            raise RuntimeError("The launcher lost track of a deferred association")

    def adopt_previous(self):
        # Run the original native installation before moving it. An unrecorded
        # command could equally be a wrapper on a disconnected drive.
        self.generated.write_text(self.legacy_entry)
        self.restart_for_registration(self.previous)
        self.expect_current_handler(self.previous)
        old_entry = self.generated.read_text()
        if f'X-OpenClaw-Exec="{self.previous}" %u' not in old_entry.splitlines() or self.preferences.read_bytes() != self.single_default:
            raise RuntimeError("Startup did not record the selected native command in place")
        self.previous.unlink()
        return old_entry

    def restart_for_registration(self, executable=None):
        from gi.repository import Gio, GLib

        bus, context = self.bus, self.context
        # Setup claims the panel bridge after synchronous registration.
        # Wake on ownership instead of paying a polling interval for
        # every restart. Still verify the owner is this exact process.
        app = self.restart(executable=executable or self.binary)
        bridge = "ai.openclaw.Desktop"
        ready = False

        def appeared(_connection, _name, _unique):
            nonlocal ready
            ready = True

        deadline = time.monotonic() + 10
        timer = GLib.timeout_source_new(100)
        timer.set_callback(lambda *_: GLib.SOURCE_CONTINUE)
        watch = None
        context.push_thread_default()
        try:
            timer.attach(context)
            watch = Gio.bus_watch_name_on_connection(
                bus, bridge, Gio.BusNameWatcherFlags.NONE, appeared, None,
            )
            while time.monotonic() < deadline:
                if app.poll() is not None:
                    raise RuntimeError("Desktop exited during link registration")
                if not ready:
                    context.iteration(True)
                    continue
                try:
                    pid, = bus.call_sync(
                        "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                        "GetConnectionUnixProcessID", GLib.Variant("(s)", (bridge,)), None,
                        Gio.DBusCallFlags.NONE, 1000, None,
                    ).unpack()
                    if pid == app.pid:
                        return app
                except GLib.Error as error:
                    if not error.matches(Gio.dbus_error_quark(), Gio.DBusError.NAME_HAS_NO_OWNER):
                        raise
                ready = False
            raise RuntimeError("Timed out waiting for link registration before panel startup")
        finally:
            if watch is not None:
                Gio.bus_unwatch_name(watch)
            timer.destroy()
            context.pop_thread_default()


class GatewaySwitchFixture(GatewayFixture):
    def __init__(self, artifacts_dir):
        super().__init__(artifacts_dir)
        self.RequestHandlerClass = SwitchHandler
        self.chrome = WindowChromeFixture(None)
        self.vault = None
        self.restarted_app = None
        self.loads = {"primary": 0, "secondary": 0}
        self.reports = {}
        self.websocket_paths = []
        self.config_hash = None

    def start(self):
        self.chrome.start()
        self.vault = start_private_vault(self.chrome)
        super().start()
        self.config_hash = self.primary_hash()

    @staticmethod
    def primary_hash():
        return hashlib.sha256((Path.home() / ".openclaw/openclaw.json").read_bytes()).hexdigest()

    def windows(self, app):
        return {
            parts[0]: parts[4]
            for line in self.chrome.command("wmctrl", "-lp").splitlines()
            if len(parts := line.split(None, 4)) == 5 and parts[2] == str(app.pid)
        }

    def capture(self, name):
        if self.artifacts_dir:
            time.sleep(1)
            self.chrome.command("import", "-window", "root", str(self.artifacts_dir / f"gateway-switch-{name}.png"))

    def record(self, name, result=True):
        self.chrome.record(name, result)
        if self.primary_hash() != self.config_hash:
            raise RuntimeError(f"{name} changed the Primary Gateway config")

    def exercise(self, app, binary, wait, Atspi, restart):
        def in_active_window(node):
            while node is not None and node.get_localized_role_name() != "application":
                if node.get_state_set().contains(Atspi.StateType.ACTIVE):
                    return True
                node = node.get_parent()
            return False

        def click(label, role=("button", "push button", "toggle button"), *, predicate=in_active_window):
            bounds = None

            def ready(node):
                nonlocal bounds
                if not predicate(node):
                    return False
                component = node.get_component_iface()
                if component is None:
                    return False
                # Snapshot geometry while wait can still reacquire replaced WebKit accessibles.
                component.scroll_to(Atspi.ScrollType.ANYWHERE)
                bounds = component.get_extents(Atspi.CoordType.SCREEN)
                return True

            wait(label, role, predicate=ready)
            self.chrome.command("xdotool", "mousemove", str(bounds.x + bounds.width // 2),
                                str(bounds.y + bounds.height // 2), "click", "1")

        def focus_input(label):
            click(label, ("entry", "text", "password text"), predicate=lambda node:
                  node.get_state_set().contains(Atspi.StateType.EDITABLE) and in_active_window(node))

        def fill(label, value):
            focus_input(label)
            self.chrome.command("xdotool", "key", "ctrl+a")
            self.chrome.command("xdotool", "type", "--clearmodifiers", "--delay", "10", value)

        def select_auth(method):
            click("Authentication", "combo box")
            self.chrome.command("xdotool", "key", {"token": "Home", "password": "End"}[method], "Return")

        def select(name, window):
            self.chrome.command("wmctrl", "-ia", window)
            click("Select " + name)
            wait("Selected: " + name)

        wait("Primary Gateway", "heading")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "main window")
        self.chrome.command("wmctrl", "-ir", main, "-e", "0,35,45,1050,720")
        time.sleep(0.3)
        initial = self.chrome.geometry(main)
        self.capture("before-primary")
        wait("Selected: Primary Gateway")
        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        wait("Your Gateways, in one place", "heading")
        click("Add Gateway")
        wait("Add Gateway", "heading")
        fill("Name", "Studio Gateway")
        fill("Gateway URL", f"http://127.0.0.1:{self.server_port}/secondary/")
        select_auth("token")
        fill("Gateway token (optional)", "synthetic-gateway-token")
        click("Save Gateway")
        wait("Saved Studio Gateway.")
        wait("Manage Gateways", "heading")
        self.capture("after-saved")
        self.record("saved profile through local editor and system credential vault")

        for name in ("Studio Gateway", "Primary Gateway", "Studio Gateway"):
            select(name, main)
            if main not in self.windows(app) or self.chrome.geometry(main) != initial:
                raise RuntimeError("Gateway selection replaced or resized the main native shell")
        self.record("same shell A to B to A to B", {"window": main, "geometry": initial})
        self.capture("after-selected")
        self.chrome.until(lambda: any(r["page"] == "secondary" and r["tokenMatches"] for r in self.reports.values()),
                          "saved token delivered only to the target dashboard")
        self.record("saved token delivered to secondary dashboard")
        self.open_native_menu(app, "Quick Chat")
        quickchat = self.chrome.until(
            lambda: next((window for window, title in self.windows(app).items() if title == "Quick Chat"), None),
            "the native Quick Chat window",
        )
        self.chrome.command("wmctrl", "-ia", quickchat)
        self.chrome.until(lambda: int(self.chrome.command("xprop", "-root", "_NET_ACTIVE_WINDOW").split()[-1], 16)
                          == int(quickchat, 16), "native Quick Chat focus")
        quick_input = wait("Quick Chat message", ("entry", "text"), predicate=in_active_window)
        bounds = quick_input.get_component_iface().get_extents(Atspi.CoordType.SCREEN)
        self.chrome.command("xdotool", "mousemove", str(bounds.x + bounds.width // 2),
                            str(bounds.y + bounds.height // 2), "click", "1")
        self.chrome.until(lambda: "/fixture/" in self.websocket_paths, "Primary native chat RPC demand")
        self.chrome.command("xdotool", "key", "Escape")
        self.chrome.until(lambda: len(self.windows(app)) == 2, "Quick Chat to hide")
        self.chrome.command("wmctrl", "-ia", main)
        self.record("Quick Chat RPC stays on Primary while Studio is selected")
        click("Advance dashboard state")
        wait("Independent dashboard state: 1")
        previous_loads = dict(self.loads)
        select("Studio Gateway", main)
        wait("Independent dashboard state: 1")
        if self.loads != previous_loads:
            raise RuntimeError("Selecting the current Gateway reset its dashboard")
        self.record("reselect preserves current dashboard state")

        for action in ("Back", "Connect to Gateway"):
            self.open_native_menu(app, "Connection Settings")
            wait("Connection Settings", "heading")
            entry = wait("Gateway URL", ("entry", "text"), predicate=lambda node:
                         node.get_state_set().contains(Atspi.StateType.EDITABLE) and in_active_window(node))
            if Atspi.Text.get_text(entry.get_text_iface(), 0, -1) != f"ws://127.0.0.1:{self.server_port}/fixture/":
                raise RuntimeError("Connection Settings did not describe Primary while Studio was selected")
            self.capture("primary-settings-" + ("cancel" if action == "Back" else "save"))
            config_path = Path.home() / ".openclaw/openclaw.json"
            before_settings = json.loads(config_path.read_text())
            click(action)
            wait("Studio Gateway", "heading")
            wait("Selected: Studio Gateway")
            if json.loads(config_path.read_text()) != before_settings:
                raise RuntimeError("Saving the same Primary connection changed its settings")
            if action == "Connect to Gateway":
                # Explicit Save may normalize JSON formatting; window selection
                # before and after this operation must still preserve its bytes.
                self.config_hash = self.primary_hash()
            if main not in self.windows(app) or self.chrome.geometry(main) != initial:
                raise RuntimeError("Primary Connection Settings replaced or resized the saved Gateway shell")
            self.record("Primary Connection Settings " + ("cancel" if action == "Back" else "save") + " returns to Studio")

        studio = [report for report in self.reports.values() if report["page"] == "secondary"]
        if not studio or not studio[-1]["device"]:
            raise RuntimeError("Saved Gateway dashboard could not use origin storage")

        links = DesktopLinks(self.chrome, binary, restart)
        mime, applications = links.mime, links.applications
        generated, cache = links.generated, links.cache
        preferences, single_default = links.preferences, links.single_default
        installed, launcher = links.installed, links.launcher
        # This is a new session. Recreate a recorded, now offline
        # installation before testing fallback and Studio restoration.
        registered = generated.read_text().splitlines(keepends=True)
        links.install_package()
        system_data = os.environ["XDG_DATA_DIRS"]
        alternate = Path(system_data) / "applications"
        alternate.mkdir()
        os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
        links.write_launcher(binary.name)
        launcher.with_name("mimeinfo.cache").write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        previous, legacy_entry = links.previous, links.legacy_entry
        previous.parent.mkdir()
        shutil.copy2(binary, previous)
        preferences.write_bytes(single_default)
        (installed / binary.name).unlink()
        old_entry = links.adopt_previous()

        # GIO can skip a stale Exec and use a working launcher with the same
        # desktop ID. Check actual delivery since the ID can stay unchanged.
        receiver = installed / "link-receiver"
        receiver.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/link-received"\n')
        receiver.chmod(0o700)
        received = Path.home() / "link-received"

        def restart_with_receiver(handler_id, *, offline=None, redirect=None):
            selected = preferences.read_bytes()
            saved = generated.read_bytes()
            links.expect_handler(handler_id)
            unavailable = receiver.with_suffix(".offline")
            if offline is not None:
                offline.rename(unavailable)
            app = links.restart_for_registration()
            if offline is not None:
                unavailable.rename(offline)
            if preferences.read_bytes() != selected or generated.read_bytes() != saved:
                raise RuntimeError(f"Restart displaced the selected command for {handler_id}")
            if redirect is not None:
                destination = installed if redirect.is_dir() else receiver
                redirect.unlink()
                redirect.symlink_to(destination)
            self.chrome.command("gio", "open", "openclaw://dashboard")
            self.chrome.until(lambda: received.exists() and received.read_text() == "openclaw://dashboard\n",
                              f"URL delivered to the selected command for {handler_id}")
            received.unlink()
            return app

        for stale in (launcher, generated):
            working = alternate / stale.name
            working.write_text(
                f"[Desktop Entry]\nType=Application\nName=Link Router\nExec={receiver.name} %u\nMimeType={mime};\n"
            )
            preferences.write_text(f"[Default Applications]\n{mime}={stale.name};\n")
            app = restart_with_receiver(stale.name)
            app = restart_with_receiver(stale.name, offline=receiver)
            working.unlink()
        self.record("restart preserves working launchers shadowed by stale copies of the same ID")

        # A user can edit the generated entry to launch a wrapper with the
        # original executable's name. Its file identity is different.
        preferences.write_bytes(single_default)
        indexed_entry = legacy_entry.replace(f"MimeType={mime}\n", f"MimeType={mime};\n")
        for name in (binary.name, "OpenClaw.AppImage", "OpenClaw-2026.12.23-amd64.AppImage"):
            wrapper = installed / name
            receiver.rename(wrapper)
            generated.write_text(indexed_entry.replace(f'"{previous}"', str(wrapper)))
            app = restart_with_receiver(generated.name)
            if name == binary.name:
                for command in (str(wrapper), f'"{wrapper}"'):
                    generated.write_text(legacy_entry.replace(f'"{previous}"', command))
                    app = restart_with_receiver(generated.name, offline=wrapper)
                for visibility in ("NoDisplay=false\n", ""):
                    visible = legacy_entry.replace("NoDisplay=true\n", visibility)
                    generated.write_text(visible.replace(str(previous), str(wrapper)))
                    app = restart_with_receiver(generated.name, offline=wrapper)
                # Editing a previously recorded command also keeps the wrapper.
                generated.write_text("".join(
                    f'Exec="{wrapper}" %u\n' if line.startswith("Exec=") else line for line in registered
                ))
                app = restart_with_receiver(generated.name, offline=wrapper)
            if name == "OpenClaw.AppImage":
                generated.write_text(indexed_entry.replace(str(previous), str(wrapper)) + f"TryExec={wrapper}\n")
                app = restart_with_receiver(generated.name, offline=wrapper)
            wrapper.rename(receiver)
        # A renamed image registered by Tauri has neither a version nor a suffix.
        renamed = installed / "OpenClaw"
        receiver.rename(renamed)
        generated.write_text(legacy_entry.replace(str(previous), str(renamed)))
        app = restart_with_receiver(generated.name, offline=renamed)
        renamed.rename(receiver)
        # The same symlink can select a different program after startup.
        alias = installed / binary.name
        alias.symlink_to(binary)
        generated.write_text(indexed_entry.replace(f'"{previous}"', str(alias)))
        app = restart_with_receiver(generated.name, redirect=alias)
        current = installed / "current"
        current.symlink_to(binary.parent)
        generated.write_text(indexed_entry.replace(f'"{previous}"', str(current / binary.name)))
        app = restart_with_receiver(generated.name, redirect=current)
        current.unlink()
        alias.unlink()
        alias.symlink_to(binary)
        self.record("restart keeps user wrappers, executable symlinks and directory symlinks")

        def stale_registration(cached_id=generated.name, *, fallback=None):
            os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
            generated.write_text(old_entry)
            # Seed the same cache bytes even on systems without desktop-file-utils.
            handlers = f"{cached_id};{fallback.name}" if fallback else cached_id
            for entry, cached in ((generated, handlers), (launcher, launcher.name)):
                entry.with_name("mimeinfo.cache").write_text(f"[MIME Cache]\n{mime}={cached};\n")
            if self.chrome.command("xdg-mime", "query", "default", mime) != cached_id:
                raise RuntimeError("The desktop cache did not retain the offline handler")
            links.expect_handler((fallback or launcher).name)

        # A working GIO fallback does not imply the user selected it.
        # The preferred package may even have been uninstalled.
        preferences.unlink(missing_ok=True)
        links.write_launcher(f"{binary.name} %u")
        fallback_router = applications / "link-router.desktop"
        packaged = f"[Default Applications]\n{mime}={launcher.name};\n".encode()
        for fallback, saved in ((None, None), (fallback_router, None), (fallback_router, packaged)):
            if saved:
                launcher.unlink()
                preferences.write_bytes(saved)
            if fallback:
                fallback.write_text(
                    f"[Desktop Entry]\nType=Application\nName=Router\nExec={receiver.name} %u\nMimeType={mime};\n"
                )
            stale_registration(fallback=fallback)
            original_cache = cache.read_bytes()
            app = links.restart_for_registration()
            links.expect_current_handler()
            current_prefs = preferences.read_bytes() if preferences.exists() else None
            if current_prefs != saved or cache.read_bytes() != original_cache:
                raise RuntimeError("Repair with an implicit fallback changed the handler order")
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("The repaired handler lost its place in XDG")
            if fallback:
                fallback.unlink()
        self.record("restart repairs the moved command beside a package or router")

        def expect_dashboard_link(main):
            self.chrome.command("xdotool", "windowminimize", "--sync", main)
            self.chrome.until(lambda: "_NET_WM_STATE_HIDDEN" in self.chrome.state(main), "minimized dashboard")
            self.chrome.command("gio", "open", "openclaw://dashboard")
            self.chrome.until(lambda: "_NET_WM_STATE_HIDDEN" not in self.chrome.state(main), "dashboard link")

        # Check the stale index before saving an ordered choice. Newer
        # xdg-utils can resolve the second saved ID before consulting it.
        preferences.unlink()
        links.write_launcher(f"{receiver.name} %u")
        stale_registration()
        ordered = f"[Default Applications]\n{mime}={generated.name};{launcher.name};\n".encode()
        preferences.write_bytes(ordered)
        self.chrome.command("gio", "open", "openclaw://dashboard")
        self.chrome.until(lambda: received.exists() and received.read_text() == "openclaw://dashboard\n",
                          "dashboard link delivered to the saved fallback")
        received.unlink()
        links.write_launcher(binary.name)
        before_restart = set(self.reports)
        app = restart("openclaw://dashboard")
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        links.expect_current_handler()
        if preferences.read_bytes() != ordered:
            raise RuntimeError("Repair discarded the user's fallback order")
        self.record("restart repairs a moved link handler without discarding the fallback launcher")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "restored main window")
        expect_dashboard_link(main)
        self.capture("after-restart")
        self.record("first-launch dashboard deep link restores saved selection from system credential vault")
        restored = self.chrome.until(lambda: next((report for key, report in self.reports.items()
                                                   if key not in before_restart and report["page"] == "secondary"), None),
                                     "restored Studio dashboard report")
        if restored["device"] != studio[-1]["device"]:
            raise RuntimeError("Restarting the app discarded the saved Gateway dashboard's origin storage")
        self.record("saved Gateway dashboard keeps its origin storage across restart")

        # The system cache can outlive the package. Exercise first launch
        # with a URL-capable entry and a quoted choice with no saved fallback.
        saved_cache = cache.read_bytes()
        (installed / binary.name).unlink()
        for command, saved in ((f"{binary.name} %u", None), (binary.name, single_default)):
            links.write_launcher(command)
            generated.unlink()
            cache.unlink(missing_ok=True)
            executable = binary
            if saved is None:
                preferences.unlink()
            else:
                preferences.write_bytes(saved)
                # Generic xdg-utils can skip a saved ID when Exec is quoted.
                executable = Path.home() / "Moved app" / binary.name
                executable.parent.mkdir()
                shutil.copy2(binary, executable)
            if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                raise RuntimeError("The system cache did not retain the unavailable launcher")
            if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
                raise RuntimeError("GIO still resolved the unavailable launcher")
            app = links.restart_for_registration(executable)
            links.expect_current_handler(executable)
            if saved is not None and preferences.read_bytes() != saved:
                raise RuntimeError("Restoring the missing handler changed the saved choice")
            if f"{mime}={generated.name};" not in cache.read_text().splitlines():
                raise RuntimeError("The system index can displace the restored command")
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("xdg-open still points to the unavailable package")
        (installed / binary.name).symlink_to(binary)
        if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
            raise RuntimeError("The returning package displaced a quoted global selection")
        wait("Studio Gateway", "heading")
        expect_dashboard_link(self.chrome.until(lambda: next(iter(self.windows(app)), None), "quoted launcher"))
        fallback_router.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec={receiver.name} %u\nMimeType={mime};\n"
        )
        cache.write_text(f"[MIME Cache]\n{mime}={fallback_router.name};{generated.name};\n")
        # 1.1.3 needs the first cache slot to reach the second saved ID.
        # 1.2.1 can reach it from the preference list alone.
        ordered = f"[Default Applications]\n{mime}={generated.name};{fallback_router.name};\n".encode()
        preferences.write_bytes(ordered)
        saved_order = cache.read_bytes()
        unavailable = receiver.with_suffix(".offline")
        receiver.rename(unavailable)
        app = links.restart_for_registration(executable)
        unavailable.rename(receiver)
        if preferences.read_bytes() != ordered or cache.read_bytes() != saved_order:
            raise RuntimeError("Startup displaced a saved fallback for the quoted app")
        links.expect_current_handler(executable)
        self.chrome.command("xdg-open", "openclaw://dashboard")
        self.chrome.until(lambda: received.exists() and received.read_text() == "openclaw://dashboard\n",
                          "dashboard link delivered to the cached fallback")
        received.unlink()
        wait("Studio Gateway", "heading")
        expect_dashboard_link(self.chrome.until(lambda: next(iter(self.windows(app)), None), "quoted primary"))
        self.record("restart leaves the named fallback reachable behind a quoted choice")

        preferences.write_bytes(single_default)
        for query_error in (False, True):
            if query_error:
                stub = installed / "xdg-mime"
                stub.write_bytes(links.failed_query)
                stub.chmod(0o700)
            app = links.restart_for_registration(executable)
            if query_error:
                stub.unlink()
            links.expect_current_handler(executable)
            # A cached ID alone does not prove delivery. Generic xdg-open
            # cannot run this quoted command even when xdg-mime reports it.
            if preferences.read_bytes() != single_default or cache.read_bytes() != saved_order:
                raise RuntimeError("The quoted choice displaced a working cache leader")
            self.chrome.command("xdg-open", "openclaw://dashboard")
            self.chrome.until(lambda: received.exists() and received.read_text() == "openclaw://dashboard\n",
                              "dashboard link delivered to the implicit fallback")
            received.unlink()
        fallback_router.unlink()
        self.record("restart recovers from a stale package cache with and without saved defaults")

        # The saved apps are both offline. Only the existing cached
        # fallback can handle a URL until one of them returns.
        (installed / binary.name).unlink()
        two_offline = f"[Default Applications]\n{mime}={launcher.name};backup.desktop;\n".encode()
        preferences.write_bytes(two_offline)
        generated.write_text(old_entry)
        cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
        app = links.restart_for_registration()
        links.expect_current_handler()
        (installed / binary.name).symlink_to(binary)
        links.write_launcher(f"{binary.name} %u")
        links.expect_handler(launcher.name)
        if preferences.read_bytes() != two_offline:
            raise RuntimeError("Repairing a cached fallback replaced a saved list")
        links.write_launcher(binary.name)
        self.record("restart repairs a moved fallback behind an unavailable list")

        # The package and portable image share a desktop ID. Starting
        # the native binary must not take over a working portable image.
        handler = applications / "test-handler.desktop"
        router = Path.home() / "Link Router"
        router.symlink_to("/usr/bin/true")
        handler.write_text(
            "[Desktop Entry]\nType=Application\nName=Test handler\nNoDisplay=true\n"
            f'Exec="{router}" %u\nMimeType={mime};\n'
        )
        mixed = f"[Default Applications]\n{mime}={generated.name};{handler.name};\n".encode()
        preferences.write_bytes(mixed)
        # A separate echo receiver lets GIO show exactly where the URL went.
        # Only the private fixture copy has the Type 2 marker in ELF padding.
        echo = bytearray(Path("/usr/bin/echo").read_bytes())
        if echo[:4] != b"\x7fELF" or echo[8:11] != bytes(3):
            raise RuntimeError("Expected an ELF echo with unused AppImage marker bytes")
        echo[8:11] = b"AI\x02"
        image = previous.with_name("OpenClaw.AppImage")
        image.write_bytes(echo)
        image.chmod(0o700)
        image_entry = legacy_entry.replace(str(previous), str(image))
        generated.write_text(image_entry)
        (launcher.parent / "mimeapps.list").write_text(f"[Default Applications]\n{mime}={launcher.name};\n")
        links.expect_handler(generated.name)
        if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
            raise RuntimeError("The separate old image did not receive the dashboard link")
        cli = Path.home() / ".openclaw/bin/openclaw"
        disabled_cli = cli.with_name("openclaw-disabled")
        primary_config = Path.home() / ".openclaw/openclaw.json"
        saved_config = primary_config.read_bytes()
        cli.rename(disabled_cli)
        primary_config.write_text(json.dumps({"gateway": {"mode": "local"}}))
        unavailable_hash = self.primary_hash()
        try:
            app = restart()
            wait("Studio Gateway", "heading")
            wait("Selected: Studio Gateway")
            if self.primary_hash() != unavailable_hash:
                raise RuntimeError("Saved Gateway restoration modified the unavailable Primary config")
            self.chrome.record("saved Gateway restores without a configured Primary or installed CLI", True)
            self.capture("without-primary")
        finally:
            primary_config.write_bytes(saved_config)
            disabled_cli.rename(cli)
        if preferences.read_bytes() != mixed or generated.read_text() != image_entry:
            raise RuntimeError("Native startup changed the selected image or its fallback")
        if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
            raise RuntimeError("The portable image lost the dashboard link to the native application")
        self.record("native restart keeps the selected AppImage and its third-party fallback")

        # A generic user default created in one session would mask a
        # different desktop's system preference on the next login.
        os.environ["XDG_DATA_DIRS"] = system_data
        cache.unlink()
        legacy_native = legacy_entry.replace(str(previous), str(binary))
        generated.write_text(legacy_native)
        preferences.unlink()
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        system_config = Path(os.environ["XDG_CONFIG_DIRS"])
        system_config.mkdir()
        desktop = preferences.with_name("xfce-mimeapps.list")
        desktop.write_bytes(single_default)
        gnome = system_config / "gnome-mimeapps.list"
        gnome.write_text(f"[Default Applications]\n{mime}={handler.name};\n")
        links.expect_handler(generated.name)
        app = restart()
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "main after restoring fixture CLI")
        links.expect_current_handler(declaration=mime)
        if preferences.exists() or desktop.read_bytes() != single_default:
            raise RuntimeError("Repair replaced the desktop-specific selection")
        if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
            raise RuntimeError("Generic XDG lookup missed the repaired desktop selection")
        os.environ["XDG_CURRENT_DESKTOP"] = "GNOME"
        links.expect_handler(handler.name)
        self.record("restart repairs the selected desktop handler and preserves another desktop's selection")

        # A cache hit without an explicit choice must not create a generic
        # override either. The other session still needs its own default.
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        desktop.unlink()
        generated.write_text(legacy_native)
        cache.write_bytes(saved_cache)
        links.expect_handler(generated.name)
        app = links.restart_for_registration()
        links.expect_current_handler()
        if preferences.exists():
            raise RuntimeError("A cached OpenClaw entry became a generic default")
        os.environ["XDG_CURRENT_DESKTOP"] = "GNOME"
        links.expect_handler(handler.name)
        self.record("restart keeps a cache-only repair scoped to the existing launcher")

        # Only GNOME knows about this router. In XFCE the sole user default
        # points at the missing package and only its system cache remains.
        preferences.write_bytes(packaged)
        generated.unlink()
        cache.unlink()
        (installed / binary.name).unlink()
        os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
        links.expect_handler(handler.name)
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
            raise RuntimeError("XFCE did not find the cached package")
        if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
            raise RuntimeError("XFCE still has a working fallback")
        app = links.restart_for_registration()
        os.environ["XDG_CURRENT_DESKTOP"] = "GNOME"
        links.expect_handler(handler.name)
        if preferences.read_bytes() != packaged or not generated.is_file():
            raise RuntimeError("Package recovery must only restore the launcher")
        self.record("restart keeps another desktop's selection when the package is unavailable")
        del os.environ["XDG_CURRENT_DESKTOP"]
        gnome.unlink()

        # A stale launcher can survive the package binary. A full uninstall
        # removes both. In either case the saved ID must win on reinstall.
        package_cache = launcher.with_name("mimeinfo.cache")
        package_defaults = launcher.with_name("mimeapps.list")
        hidden = handler.with_suffix(".offline")
        handler.rename(hidden)
        for removed in (False, True):
            if removed:
                launcher.unlink()
                package_cache.unlink()
                package_defaults.unlink()
            generated.unlink()
            cache.unlink(missing_ok=True)
            app = restart()
            wait("Studio Gateway", "heading")
            wait("Selected: Studio Gateway")
            links.expect_current_handler()
            main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "fallback window")
            expect_dashboard_link(main)
            if preferences.read_bytes() != packaged:
                raise RuntimeError("The fallback replaced the saved package selection")
            (installed / binary.name).symlink_to(receiver)
            links.write_launcher(f"{binary.name} %u")
            links.expect_handler(launcher.name)
            self.chrome.command("gio", "open", "openclaw://dashboard")
            self.chrome.until(lambda: received.exists() and received.read_text() == "openclaw://dashboard\n",
                              "dashboard link delivered to the reinstalled package")
            received.unlink()
            if preferences.read_bytes() != packaged:
                raise RuntimeError("Reinstall changed the saved package selection")
            (installed / binary.name).unlink()
        hidden.rename(handler)
        package_cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        package_defaults.write_bytes(packaged)
        links.write_launcher(binary.name)
        self.record("restart preserves package priority across uninstall and reinstall")

        # No desktop-specific preference protects this fallback. Even its
        # desktop file disappears when the router's drive is unmounted.
        fallback = alternate / "saved-router.desktop"
        fallback.write_text(
            f"[Desktop Entry]\nType=Application\nName=Link Router\nExec={receiver.name} %u\nMimeType={mime};\n"
        )
        generic = system_config / "mimeapps.list"
        generic.write_text(f"[Default Applications]\n{mime}={fallback.name};\n")
        generated.write_text(old_entry)
        cache.unlink(missing_ok=True)
        app = restart_with_receiver(fallback.name, offline=fallback)
        self.record("restart keeps a system fallback when both it and the package are offline")
        generic.unlink()
        fallback.unlink()
        (installed / binary.name).symlink_to(binary)
        os.environ["XDG_DATA_DIRS"] = system_data

        # The router advertises the scheme but was never selected here.
        # GIO chooses it automatically while the preferred copy is missing.
        image.unlink()
        generated.write_text(old_entry)
        preferences.write_bytes(single_default)
        cache.write_text(f"[MIME Cache]\n{mime}={handler.name};{generated.name};\n")
        links.expect_handler(handler.name)
        app = restart()
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "main after restoring link handler")
        links.expect_current_handler()
        if preferences.read_bytes() != single_default:
            raise RuntimeError("Repair changed the saved default after an implicit fallback")
        self.record("restart restores the preferred handler after an implicit fallback")

        self.chrome.command("xdg-mime", "default", handler.name, mime)
        links.expect_handler(handler.name)

        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        settings = next(window for window in self.windows(app) if window != main)
        click("Edit Studio Gateway")
        wait("Edit Gateway", "heading")
        click("Connection type", "combo box")
        self.chrome.command("xdotool", "key", "End", "Return")
        fill("SSH target", f"fixture@127.0.0.1:{urlsplit(self.refused_url).port}")
        recovery_geometry = self.chrome.geometry(main)
        click("Save Gateway")
        wait("Saved Studio Gateway.")
        self.chrome.close_window(settings)
        self.chrome.command("wmctrl", "-ia", main)
        wait("Edit Gateway", "heading")
        wait("SSH connection failed:", prefix=True)
        self.capture("failed-edit-recovery")
        click("Connection type", "combo box")
        self.chrome.command("xdotool", "key", "Home", "Return")
        fill("Gateway URL", f"http://127.0.0.1:{self.server_port}/secondary/")
        select_auth("token")
        fill("Gateway token (optional)", "synthetic-gateway-token")
        click("Save Gateway")
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        if main not in self.windows(app) or self.chrome.geometry(main) != recovery_geometry:
            raise RuntimeError("Profile edit recovery replaced or resized the native shell")
        self.record("failed SSH profile edit recovers through local settings in the same shell")
        self.capture("after-edit-recovery")

        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        settings = next(window for window in self.windows(app) if window != main)
        click("Edit Studio Gateway")
        wait("Edit Gateway", "heading")
        fill("Gateway URL", self.refused_url)
        recovery_geometry = self.chrome.geometry(main)
        click("Save Gateway")
        wait("Saved Studio Gateway.")
        self.chrome.close_window(settings)
        self.chrome.command("wmctrl", "-ia", main)
        wait("Could not load this Gateway. Check its address and connection, then try again.")
        wait("Edit Gateway", "heading")
        self.capture("failed-direct-edit-recovery")
        fill("Gateway URL", f"http://127.0.0.1:{self.server_port}/secondary/")
        select_auth("token")
        fill("Gateway token (optional)", "synthetic-gateway-token")
        click("Save Gateway")
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        if main not in self.windows(app) or self.chrome.geometry(main) != recovery_geometry:
            raise RuntimeError("Direct profile edit recovery replaced or resized the native shell")
        self.record("failed direct profile edit recovers through local settings in the same shell")
        self.capture("after-direct-edit-recovery")

        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        settings = next(window for window in self.windows(app) if window != main)
        click("Add Gateway")
        wait("Add Gateway", "heading")
        fill("Name", "Unavailable Gateway")
        fill("Gateway URL", self.refused_url)
        click("Save Gateway")
        wait("Saved Unavailable Gateway.")
        self.chrome.close_window(settings)
        self.chrome.command("wmctrl", "-ia", main)
        click("Select Unavailable Gateway")
        wait("Could not load this Gateway. Check its address and connection, then try again.")
        self.capture("failed-direct-selection")

        # Even as an explicit fallback, repairing OpenClaw could displace
        # a working handler selected by another preference file.
        saved_defaults = preferences.read_bytes()
        other_order = f"[Default Applications]\n{mime}=offline.desktop;{generated.name};\n".encode()
        desktop.write_bytes(other_order)
        generated.write_text(old_entry)
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        links.expect_handler(handler.name)
        app = restart()
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "main after refused selection")
        links.expect_handler(handler.name)
        if preferences.read_bytes() != saved_defaults or desktop.read_bytes() != other_order:
            raise RuntimeError("Fallback repair changed a working selection")
        desktop.unlink()
        del os.environ["XDG_CURRENT_DESKTOP"]
        self.record("restart preserves the user's openclaw:// handler")
        self.record("failed direct selection does not replace the remembered Studio Gateway")
        self.capture("after-refused-selection-restart")

        # Neither resolver can see the user's chosen app while it is offline.
        router.unlink()
        (launcher.parent / "mimeapps.list").unlink()
        stale_registration()
        app = restart()
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "main after handler outage")
        if preferences.read_bytes() != saved_defaults:
            raise RuntimeError("Restart replaced the temporarily unavailable handler")
        router.symlink_to("/usr/bin/true")
        links.expect_handler(handler.name)
        self.record("restart preserves the selected handler while its executable is offline")

        # GIO checks both the rest of the list and lower-priority files.
        fallback = f"[Default Applications]\n{mime}={handler.name};{generated.name};\n".encode()
        for defaults in ({preferences: fallback}, {desktop: saved_defaults, preferences: single_default}):
            for path, content in defaults.items():
                path.write_bytes(content)
            if desktop in defaults:
                os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            router.unlink()
            stale_registration(handler.name if desktop in defaults else generated.name)
            app = links.restart_for_registration()
            links.expect_current_handler()
            if any(path.read_bytes() != content for path, content in defaults.items()):
                raise RuntimeError("Repair promoted the fallback over the user's preferred handler")
            router.symlink_to("/usr/bin/true")
            links.expect_handler(handler.name)
        desktop.unlink()
        del os.environ["XDG_CURRENT_DESKTOP"]
        self.record("restart respects fallback order within and across preference files")

        # A system-wide router can also use the same ID as Tauri's user
        # entry. Creating that entry would shadow the router on its return.
        generated.unlink()
        # A slash in the relative path becomes a dash in the desktop ID.
        nested = launcher.parent / generated.name.replace("-", "/", 1)
        nested.parent.mkdir()
        handler.rename(nested)
        preferences.write_bytes(single_default)
        links.expect_handler(generated.name)
        router.unlink()
        links.expect_handler(launcher.name)
        app = restart()
        wait("Studio Gateway", "heading")
        wait("Selected: Studio Gateway")
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "main after router outage")
        if generated.exists() or preferences.read_bytes() != single_default:
            raise RuntimeError("Restart shadowed the system's link handler")
        router.symlink_to("/usr/bin/true")
        links.expect_handler(generated.name)
        self.record("restart leaves the system handler visible when its executable returns")

        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        settings = next(window for window in self.windows(app) if window != main)
        click("Remove Unavailable Gateway")
        wait("Remove Gateway?", "heading")
        click("Remove Gateway")
        wait("1 saved Gateway")
        self.chrome.close_window(settings)
        self.chrome.until(lambda: len(self.windows(app)) == 1, "temporary refused profile manager to close")

        self.open_native_menu(app, "Open Studio Gateway in New Window")
        self.chrome.until(lambda: len(self.windows(app)) == 2, "a separate Gateway window")
        secondary = next(window for window in self.windows(app) if window != main)
        self.chrome.command("wmctrl", "-ia", secondary)
        click("Advance dashboard state")
        wait("Independent dashboard state: 1")
        previous_loads = dict(self.loads)
        self.chrome.command("wmctrl", "-ia", main)
        self.open_native_menu(app, "Studio Gateway")
        time.sleep(0.4)
        if len(self.windows(app)) != 2 or self.loads != previous_loads:
            raise RuntimeError("Focus Gateway created or navigated a native window")
        self.record("native focus reuses an existing window without navigation", {"windows": self.windows(app)})
        self.open_native_menu(app, "Open Studio Gateway in New Window")
        self.chrome.until(lambda: len(self.windows(app)) == 3, "an independent third native window")
        self.record("new window always creates independent Gateway shell", {"windows": self.windows(app)})
        self.capture("after-windows")

        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        click("Edit Studio Gateway")
        wait("Edit Gateway", "heading")
        for method in ("token", "password"):
            select_auth(method)
            # WebKitGTK exposes password placeholders as text; reveal to read the actual value.
            click("Show credential")
            entry = wait(f"Gateway {method} (optional)", ("entry", "text"), predicate=lambda node:
                         node.get_state_set().contains(Atspi.StateType.EDITABLE) and in_active_window(node))
            if Atspi.Text.get_text(entry.get_text_iface(), 0, -1):
                raise RuntimeError("The editor exposed a saved credential")
            click("Hide credential")
            wait(f"Gateway {method} (optional)", "password text", predicate=lambda node:
                 node.get_state_set().contains(Atspi.StateType.EDITABLE) and in_active_window(node))
        click("Back to Gateways")
        wait("Manage Gateways", "heading")
        self.record("saved credential is not disclosed by the editor")
        click("Remove Studio Gateway")
        wait("Remove Gateway?", "heading")
        click("Remove Gateway")
        wait("Your Gateways, in one place", "heading")
        self.chrome.until(lambda: len(self.windows(app)) == 2, "removed Gateway auxiliary windows to close")
        self.chrome.command("wmctrl", "-ia", main)
        wait("Primary Gateway", "heading")
        wait("Selected: Primary Gateway")
        self.record("remove closes auxiliary windows and restores Primary in main")
        self.capture("after-removal")
        if "/fixture/" not in self.websocket_paths:
            raise RuntimeError("The Primary Gateway RPC connection was not observed")
        if "/secondary/" in self.websocket_paths:
            raise RuntimeError("Window selection retargeted the Primary Gateway RPC client")
        self.record("Primary RPC client never connects to a secondary Gateway", {"paths": sorted(set(self.websocket_paths))})
        storage = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) / "ai.openclaw.linux/gateway-profiles"

        def stored():
            return {path for scope in storage.iterdir() for path in scope.iterdir()} if storage.is_dir() else set()

        removed = stored()
        if not removed:
            raise RuntimeError("Saved Gateway dashboards did not keep private storage")
        removed_device = studio[-1]["device"]
        before_readd = set(self.reports)
        self.open_native_menu(app, "Manage Gateways…")
        wait("Manage Gateways", "heading")
        click("Add Gateway")
        wait("Add Gateway", "heading")
        fill("Name", "Studio Gateway")
        fill("Gateway URL", f"http://127.0.0.1:{self.server_port}/secondary/")
        select_auth("token")
        fill("Gateway token (optional)", "synthetic-gateway-token")
        click("Save Gateway")
        wait("Saved Studio Gateway.")
        select("Studio Gateway", main)
        readded = self.chrome.until(lambda: next((report for key, report in self.reports.items()
                                                  if key not in before_readd and report["page"] == "secondary"), None),
                                    "re-added Studio dashboard report")
        if readded["device"] in (None, removed_device):
            raise RuntimeError("A removed Gateway saved again reused its previous dashboard storage")
        self.record("removed Gateway saved again starts with fresh dashboard storage")
        fresh = stored() - removed
        if len(fresh) != 1:
            raise RuntimeError(f"Expected one fresh storage directory, found {len(fresh)}")
        if any(path.stat().st_mode & 0o077 for path in [storage, *storage.iterdir(), *stored()]):
            raise RuntimeError("Saved Gateway dashboard storage is readable by other users")
        # WebKitGTK keeps a data directory in use until exit, so removal completes on the next launch.
        app = restart()
        wait("Studio Gateway", "heading")
        self.chrome.until(lambda: stored() == fresh, "removed Gateway dashboard storage to be deleted")
        self.record("next launch deletes removed Gateways' dashboard storage and keeps saved ones")
        self.passed = True
        print("PASS: native Gateway selection, credential persistence, focus/new windows and removal", flush=True)

    def close(self):
        if self.restarted_app is not None and self.restarted_app.poll() is None:
            self.restarted_app.terminate()
            self.restarted_app.wait(timeout=5)
        self.shutdown()
        self.server_close()
        self.server_thread.join(timeout=5)
        stop_private_vault(self.vault)
        self.chrome.close()
        if self.artifacts_dir:
            (self.artifacts_dir / "gateway-switch-results.json").write_text(json.dumps({
                "passed": self.passed, "checks": self.chrome.checks,
                "primaryConfigSha256": self.config_hash, "loads": self.loads,
                "dashboardReports": list(self.reports.values()),
            }, indent=2) + "\n")


class LinkRegistrationFixture(GatewaySwitchFixture):
    def exercise(self, app, binary, wait, Atspi, restart):
        wait("Primary Gateway", "heading")

        links = DesktopLinks(self.chrome, binary, restart)
        mime, applications = links.mime, links.applications
        generated, cache = links.generated, links.cache
        preferences, single_default = links.preferences, links.single_default
        installed, launcher = links.installed, links.launcher
        # A generic XDG lookup can get stuck on the first stale entry
        # even though GIO already finds the next usable handler.
        offline = applications / "a-offline.desktop"
        offline.write_text(
            f"[Desktop Entry]\nType=Application\nName=Offline Router\nExec=/missing/router %u\nMimeType={mime};\n"
        )
        for indexed in (True, False):
            if not indexed:
                generated.unlink()
            tail = f"{generated.name};" if indexed else ""
            cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;{offline.name};{tail}\n")
            if self.chrome.command("xdg-mime", "query", "default", mime) != "deleted.desktop":
                raise RuntimeError("The stale handler did not take precedence in the test cache")
            links.restart_for_registration()
            links.expect_current_handler()
            if preferences.exists() or self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("Repair left XDG pointing at a missing first handler")
            if offline.name not in cache.read_text():
                raise RuntimeError("Repair dropped the offline router")
        offline.unlink()
        self.record("restart repairs a stale first handler without persisting a default")
        preferences.write_text(f"[Default Applications]\n{mime}=\n")
        cache.unlink(missing_ok=True)
        generated.unlink()
        links.restart_for_registration()
        links.expect_current_handler()
        self.record("restart registers a handler when the saved default list is empty")
        preferences.unlink()
        # Removing the advertised scheme is different from losing an index.
        original = generated.read_bytes()
        opted_out = original.replace(f"MimeType={mime};\n".encode(), b"")
        if opted_out == original:
            raise RuntimeError("No advertised URL scheme to remove")
        cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
        opted_out = opted_out.replace(b" %u\n", b" --user-option %u\n", 1)
        generated.write_bytes(opted_out)
        links.expect_handler(generated.name)
        links.restart_for_registration()
        if generated.read_bytes() != opted_out or preferences.exists():
            raise RuntimeError("Restart restored an explicitly removed MIME type")

        def expect_no_handler():
            if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
                raise RuntimeError("GIO still delivers links through the stale association")
            lookup = subprocess.run(["xdg-mime", "query", "default", mime], capture_output=True, timeout=10)
            if lookup.stdout.strip() or lookup.returncode not in (0, 4):
                raise RuntimeError("XDG still resolves the opted-out handler")

        expect_no_handler()
        self.record("restart respects a removed URL scheme even at the same path")

        # A desktop can also persist a removal outside the launcher itself.
        removed = f"[Removed Associations]\n{mime}={generated.name};\n".encode()
        system_data = os.environ["XDG_DATA_DIRS"]
        alternate = Path(system_data) / "applications"
        alternate.mkdir()
        no_command = (
            "[Desktop Entry]\nType=Application\nName=OpenClaw\nDBusActivatable=true\n"
            f"MimeType={mime};text/plain;\n"
        )
        preferences.write_bytes(removed)
        desktop = preferences.with_name("xfce-mimeapps.list")
        for selected in (False, True):
            generated.write_text(no_command)
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
            if selected:
                desktop.write_bytes(single_default)
                os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
                links.expect_handler(generated.name)
            links.restart_for_registration()
            if selected:
                del os.environ["XDG_CURRENT_DESKTOP"]
                if desktop.read_bytes() != single_default:
                    raise RuntimeError("Removing a shared association changed a desktop selection")
                desktop.unlink()
            expect_no_handler()
            fields = generated.read_text().splitlines()
            if "DBusActivatable=true" not in fields or "MimeType=text/plain;" not in fields or any(
                field.startswith("Exec=") for field in fields
            ):
                raise RuntimeError("Removing a commandless association changed the launch method or other types")
        custom = original.replace(b" %u\n", b" --user-option %u\n", 1)
        for entry, stale in (
            (original, None),
            (custom, None),
            (original.replace(f"MimeType={mime};".encode(), f"MimeType={mime};text/plain;".encode()), None),
            (custom, cache),
            (custom.replace(b"Terminal=false\n", b""), alternate / "mimeinfo.cache"),
        ):
            generated.write_bytes(entry)
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\ntext/plain=editor.desktop;\n")
            preferences.write_bytes(removed)
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("The test cache did not retain the removed association")
            links.restart_for_registration()
            expect_no_handler()
            if b"text/plain;" in entry and b"MimeType=text/plain;" not in generated.read_bytes().splitlines():
                raise RuntimeError("Removing the scheme also withdrew a different MIME type")
            if preferences.read_bytes() != removed or "text/plain=editor.desktop;" not in cache.read_text().splitlines():
                raise RuntimeError("Removing one stale association changed another preference")
            if shutil.which("update-desktop-database"):
                self.chrome.command("update-desktop-database", str(applications))
                expect_no_handler()
            cache.unlink()
            expect_no_handler()
            preferences.unlink()
            # A stale ID can still win after the removal is cleared. The
            # wrapper keeps its command and must also regain its cache slot.
            if stale:
                stale.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;\n")
                if self.chrome.command("xdg-mime", "query", "default", mime) != "deleted.desktop":
                    raise RuntimeError("Expected a stale handler before re-enabling the wrapper")
            links.restart_for_registration()
            links.expect_handler(generated.name)
            if generated.read_bytes() != entry:
                raise RuntimeError("Re-enabling the association changed the launcher")
            if preferences.exists() or self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("Clearing the removal did not restore ordinary discovery")
            if stale and stale != cache:
                if stale.read_text() != f"[MIME Cache]\n{mime}=deleted.desktop;\n":
                    raise RuntimeError("Restoring a wrapper changed the system index")
                stale.unlink()
        generated.unlink()
        cache.unlink()
        preferences.write_bytes(removed)
        links.restart_for_registration()
        if preferences.read_bytes() != removed or generated.exists():
            raise RuntimeError("Restart reclaimed an explicitly removed association")
        preferences.unlink()
        generated.write_bytes(original)
        self.record("restart respects a removal in mimeapps.list without a default")

        inactive = preferences.with_name("other-mimeapps.list")
        broken = b"[Default Applications]\nbroken\n"
        invalid_escape = f"[Default Applications]\n{mime}=invalid\\q.desktop;\n".encode()
        for invalid, moved, value in (
            (preferences, False, broken),
            (preferences, True, broken),
            (preferences, True, invalid_escape),
            (inactive, False, broken),
        ):
            if moved:
                previous = Path.home() / "missing" / binary.name
                generated.write_text(generated.read_text().replace(str(binary), str(previous)))
            else:
                generated.unlink()
                cache.unlink(missing_ok=True)
            if value == invalid_escape:
                lower = applications / "mimeapps.list"
                lower.write_bytes(single_default)
            invalid.write_bytes(value)
            links.restart_for_registration()
            if not generated.is_file() or invalid.read_bytes() != value or (invalid != preferences and preferences.exists()):
                raise RuntimeError("A malformed preference should block only a global default")
            links.expect_current_handler()
            if value == invalid_escape:
                if lower.read_bytes() != single_default:
                    raise RuntimeError("Skipping an invalid escape changed the lower default")
                lower.unlink()
            if invalid == preferences:
                preferences.unlink()
        inactive.write_bytes(single_default)
        cache.unlink(missing_ok=True)
        self.record("restart indexes a launcher without replacing malformed active or inactive preferences")

        # An interrupted registration can leave only the command on disk.
        if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
            raise RuntimeError("GIO still found an unindexed handler with no preference")
        links.restart_for_registration()
        links.expect_current_handler()
        if inactive.read_bytes() != single_default:
            raise RuntimeError("First registration modified a matching desktop preference")
        inactive.unlink()
        self.record("restart recovers a first registration missing its preference and index")

        # A moved AppImage leaves its registration in the user cache. GIO
        # skips the missing executable and finds the installed launcher.
        links.install_package()
        # Generic XDG can discover a URL-capable package by scanning
        # desktop files while GIO has no handler until the first index.
        os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
        links.write_launcher(f"{binary.name} %u")
        generated.unlink()
        cache.unlink()
        if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
            raise RuntimeError("XDG failed to discover the unindexed package")
        if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
            raise RuntimeError("GIO unexpectedly found the unindexed package")
        # A saved removal looks just like a missing index to GIO. Generic
        # XDG can still name the installed package while that removal holds.
        system_index = launcher.with_name("mimeinfo.cache")
        system_index.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        package_list = launcher.with_name("mimeapps.list")
        for command, preference in product(
            (binary.name, f"{binary.name} %u"), (preferences, applications / "mimeapps.list", package_list)
        ):
            links.write_launcher(command)
            preference.write_text(f"[Removed Associations]\n{mime}={launcher.name};\n")
            saved = {p: p.read_bytes() for p in (preference, launcher, system_index)}
            # GLib can still list the package beside its own cache. Both
            # higher-priority user removals must leave GIO without a handler.
            before = self.chrome.command("gio", "mime", mime).splitlines()[0]
            if preference != package_list and not before.startswith("No default applications"):
                raise RuntimeError("GIO did not honor the user removal before launch")
            links.restart_for_registration()
            if generated.exists() or cache.exists() or any(p.read_bytes() != v for p, v in saved.items()):
                raise RuntimeError("Registration replaced a removed package under another ID")
            if self.chrome.command("gio", "mime", mime).splitlines()[0] != before:
                raise RuntimeError("Startup changed GIO's existing package removal decision")
            preference.unlink()
        # A second build must also honor the stock package removal.
        # A missing first cache ID used to trigger a fresh registration.
        package_binary = installed / binary.name
        package_binary.unlink()
        package_binary.symlink_to("/usr/bin/echo")
        preferences.write_text(f"[Removed Associations]\n{mime}={launcher.name};\n")
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;\n")
        prior = {p: p.read_bytes() for p in (preferences, cache, system_index, launcher)}
        links.restart_for_registration()
        if generated.exists() or any(p.read_bytes() != v for p, v in prior.items()):
            raise RuntimeError("Starting another build overrode the system package removal")
        if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
            raise RuntimeError("A stale index undid an opt-out in GIO")
        cache.unlink()
        preferences.unlink()
        # An occupied generated ID must not block indexing the package.
        system_index.unlink()
        unindexed = launcher.rename(applications / launcher.name)
        generated.symlink_to(installed / "unavailable.desktop")
        links.restart_for_registration()
        links.expect_handler(launcher.name)
        if generated.readlink() != installed / "unavailable.desktop":
            raise RuntimeError("Package indexing changed the unrelated symlink")
        for opener in (("xdg-open",), ("gio", "open")):
            if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The unindexed package did not receive the URL")
        generated.unlink()
        cache.unlink()
        unindexed.rename(launcher)
        package_binary.unlink()
        package_binary.symlink_to(binary)
        links.restart_for_registration()
        links.expect_current_handler()
        if preferences.exists():
            raise RuntimeError("Restoring GIO created an explicit default")
        self.record("restart restores GIO beside a package discovered only by XDG")

        # A failed first write can also leave GIO using a system launcher
        # that advertises the scheme but discards the URL.
        links.write_launcher(binary.name)
        launcher.with_name("mimeinfo.cache").write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        for stale_cache in (False, True):
            if stale_cache:
                generated.unlink()
                cache.write_text(f"[MIME Cache]\n{mime}=old-router.desktop;\n")
                if self.chrome.command("xdg-mime", "query", "default", mime) != "old-router.desktop":
                    raise RuntimeError("The stale router was missing from the desktop cache")
            else:
                cache.unlink(missing_ok=True)
            links.expect_handler(launcher.name)
            links.restart_for_registration()
            links.expect_current_handler()
            if preferences.exists():
                raise RuntimeError("Index repair beside an old package persisted a default")
        # A GIO-only entry can coexist with a second menu's router.
        # Repair the old package without changing that menu's receiver.
        generated.unlink()
        menu = launcher.with_name("xfce-mimeinfo.cache")
        router = launcher.with_name("menu-router.desktop")
        router.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo menu %u\nMimeType={mime};\n"
        )
        menu.write_text(f"[MIME Cache]\n{mime}={router.name};\n")
        cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};\n")
        old_prefix = os.environ.get("XDG_MENU_PREFIX")
        for phase in ("before", "after"):
            if phase == "after":
                os.environ["XDG_MENU_PREFIX"] = ""
                links.restart_for_registration()
                links.expect_current_handler()
            os.environ["XDG_MENU_PREFIX"] = "xfce-"
            if self.chrome.command("xdg-mime", "query", "default", mime) != router.name:
                raise RuntimeError(f"Wrong menu handler {phase} legacy package repair")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "menu openclaw://dashboard":
                raise RuntimeError(f"Wrong menu receiver {phase} legacy package repair")
        if old_prefix is None:
            del os.environ["XDG_MENU_PREFIX"]
        else:
            os.environ["XDG_MENU_PREFIX"] = old_prefix
        menu.unlink()
        router.unlink()
        self.record("restart recovers a missing or unindexed handler beside a package that drops URLs")

        local_package = launcher.rename(applications / launcher.name)
        cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};\ntext/plain=editor.desktop;\n")
        links.expect_handler(launcher.name)
        links.restart_for_registration()
        links.expect_current_handler()
        if preferences.exists() or self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
            raise RuntimeError("The legacy package still wins or repair persisted a default")
        if "text/plain=editor.desktop;" not in cache.read_text().splitlines():
            raise RuntimeError("Repair lost another association")
        for filename in ("mimeapps.list", "defaults.list"):
            legacy = applications / filename
            old_default = f"[Default Applications]\n{mime}={launcher.name};\n".encode()
            legacy.write_bytes(old_default)
            links.expect_handler(launcher.name)
            links.restart_for_registration()
            links.expect_handler(launcher.name)
            old_package = local_package.read_bytes()
            local_package.write_bytes(old_package.replace(f"Exec={binary.name}\n".encode(), f"Exec={binary.name} %u\n".encode()))
            links.expect_handler(launcher.name)
            if legacy.read_bytes() != old_default or preferences.exists() or local_package.read_bytes() == old_package:
                raise RuntimeError("A generated default masked the selected package on upgrade")
            local_package.write_bytes(old_package)
            legacy.unlink()
        # A higher addition keeps this package ahead of the fallback,
        # even if the legacy list removes it. Generic XDG uses the cache.
        package_bytes = local_package.read_bytes()
        package_cache = cache.read_bytes()
        link_package = package_bytes.replace(f"Exec={binary.name}\n".encode(), f"Exec={binary.name} %u\n".encode())
        local_package.write_bytes(link_package)
        lower = applications / "mimeapps.list"
        preferences.write_text(f"[Added Associations]\n{mime}={launcher.name};\n")
        lower.write_text(f"[Removed Associations]\n{mime}={launcher.name};\n")
        cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};\n")
        saved_routes = {p: p.read_bytes() for p in (local_package, preferences, lower, cache)}
        links.restart_for_registration()
        links.expect_handler(launcher.name)
        if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
            raise RuntimeError("A lower removal displaced the added package")
        if any(p.read_bytes() != data for p, data in saved_routes.items()):
            raise RuntimeError("Startup changed the package or its association order")
        lower.unlink()
        # Generic XDG stops at the first cache entry, even when both
        # OpenClaw IDs have been withdrawn and the next file is gone.
        saved_handler = generated.read_bytes()
        remaining = applications / "remaining.desktop"
        remaining.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo router %u\nMimeType={mime};\n"
        )
        withdrawal = f"[Removed Associations]\n{mime}={launcher.name};{generated.name};\n".encode()
        only_package = f"[Removed Associations]\n{mime}={launcher.name};\n".encode()
        without_type = saved_handler.replace(f"MimeType={mime};".encode(), b"MimeType=text/plain;")
        for contents, handler_bytes, removals in (
            (package_bytes, saved_handler, withdrawal),
            (link_package, saved_handler, withdrawal),
            (link_package, without_type, only_package),
        ):
            preferences.write_bytes(removals)
            local_package.write_bytes(contents)
            generated.write_bytes(handler_bytes)
            cache.write_text(
                f"[MIME Cache]\n{mime}={launcher.name};deleted.desktop;{generated.name};gone.desktop;{remaining.name};\n"
                "text/plain=editor.desktop;\n"
            )
            links.restart_for_registration()
            links.expect_handler(remaining.name)
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("Package removal stranded the remaining handler")
            if local_package.read_bytes() != contents or preferences.read_bytes() != removals:
                raise RuntimeError("Withdrawing both IDs changed the package or saved associations")
            if "text/plain=editor.desktop;" not in cache.read_text().splitlines():
                raise RuntimeError("Package cleanup dropped an unrelated association")
        # A user-owned launcher must not block a separate package
        # withdrawal, including when that launcher's drive is offline.
        generated.unlink()
        target = applications.parent / "custom-handler.desktop"
        target.write_bytes(without_type)
        other_row = "x-scheme-handler/openclaw-aot=isolated.desktop;"
        incomplete = b"[Desktop Entry]\nName=OpenClaw\nNoDisplay=true\nExec=/usr/bin/true %u\n"
        malformed = {
            "invalid": b"invalid desktop file\n",
            "no-type": incomplete,
            "bad-list": incomplete + b"Type=Application\nMimeType=text/plain\\z;\n",
        }
        receiver = Path.home() / "Linked image.AppImage"
        receiver.symlink_to("/usr/bin/echo")
        files = applications / "files.desktop"
        files.write_text(remaining.read_text().replace("router %u", "files %f"))
        # Both openers recurse in the user root before looking at a
        # system entry with the same basename.
        nested = applications / "nested-router"
        nested.mkdir()
        bridge = nested / "bridge.desktop"
        bridge.write_text(remaining.read_text().replace("router %u", "nested %c"))
        system_bridge = launcher.with_name(bridge.name)
        system_bridge.write_text(remaining.read_text().replace("router %u", "system %u"))
        bare = applications / "bare.desktop"
        bare.write_text(remaining.read_text().replace("router %u", "bare"))
        unavailable = installed / "xdg-mime"
        for state in ("linked", "withdrawn", "quoted", "no-query", "files", "dangling", *malformed):
            removals = withdrawal if state == "withdrawn" else only_package
            preferences.write_bytes(removals)
            extra = f"{generated.name};" if state in ("withdrawn", "quoted", "no-query", "files", "dangling") else ""
            if state == "files":
                extra += f"{files.name};{bare.name};{bridge.name};"
            if state == "no-query":
                unavailable.write_text("#!/bin/sh\nexit 3\n")
                unavailable.chmod(0o700)
            if state in malformed:
                generated.write_bytes(malformed[state])
            else:
                if state in ("quoted", "no-query", "files"):
                    target.write_text(
                        f'[Desktop Entry]\nType=Application\nName=Image\nExec="{receiver}" %u\nMimeType={mime};\n'
                    )
                elif state == "dangling":
                    target.unlink()
                generated.symlink_to(target)
            destination = target.read_bytes() if target.exists() else None
            original = generated.lstat()
            key = f"{mime} " if state == "no-query" else mime
            cache.write_text(f"[MIME Cache]\n{key}={launcher.name};{extra}{remaining.name};\n{other_row}\n")
            links.restart_for_registration()
            if state == "no-query":
                unavailable.unlink()
            links.expect_handler(remaining.name)
            if not os.path.samestat(original, generated.lstat()) or preferences.read_bytes() != removals:
                raise RuntimeError("Package withdrawal replaced a user launcher or preference")
            if state in malformed:
                if generated.read_bytes() != malformed[state]:
                    raise RuntimeError("Repaired an unrelated malformed launcher")
            elif generated.readlink() != target or (target.read_bytes() if target.exists() else None) != destination:
                raise RuntimeError("Package cleanup changed a user link or its destination")
            backup = extra if state != "withdrawn" else ""
            if cache.read_text() != f"[MIME Cache]\n{mime}={remaining.name};{backup}\n{other_row}\n":
                raise RuntimeError("Package removal did not preserve the other routes")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A user launcher blocked package removal")
            generated.unlink()
        # Neither generic opener handles the quoted command. Don't
        # trade a working GIO route for an application that drops its URI.
        target.write_text(remaining.read_text().replace("/usr/bin/echo router", f'"{receiver}"'))
        generated.symlink_to(target)
        # GIO sees the bare system bridge, but xdg-open finds the
        # nested user file with the same basename and a URI field.
        bridge.write_bytes(remaining.read_bytes())
        system_bridge.write_bytes(bare.read_bytes())
        for session, fallback in (("", bare), ("XFCE", bare), ("", bridge)):
            # A desktop-only choice can mask the shared row at startup.
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{generated.name};{fallback.name};\n")
            if session:
                desktop.write_text(f"[Default Applications]\n{mime}={remaining.name};\n")
                os.environ["XDG_CURRENT_DESKTOP"] = session
            links.restart_for_registration()
            if session:
                links.expect_handler(remaining.name)
                del os.environ["XDG_CURRENT_DESKTOP"]
                desktop.unlink()
            links.expect_handler(generated.name)
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("Generic lookup fell through to the removed package")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("Package cleanup dropped the URI from a working GIO handler")
        generated.unlink()
        # A menu-specific router must not displace a shared command
        # that already passes links in desktops without that menu.
        original_index = system_index.read_bytes()
        menu = system_index.with_name("xfce-mimeinfo.cache")
        quoted = launcher.with_name("quoted-router.desktop")
        quoted.write_bytes(target.read_bytes())
        system_index.write_text(f"[MIME Cache]\n{mime}={quoted.name};\n")
        menu.write_text(f"[MIME Cache]\n{mime}={remaining.name};\n")
        old_prefix = os.environ.get("XDG_MENU_PREFIX")
        for later in ("", f"{remaining.name};"):
            cache.write_text(f"[MIME Cache]\n{mime}={bare.name};{launcher.name};{later}\n")
            os.environ["XDG_MENU_PREFIX"] = "xfce-"
            links.restart_for_registration()
            os.environ["XDG_MENU_PREFIX"] = ""
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "bare openclaw://dashboard":
                raise RuntimeError("Registration stranded a working handler outside the active menu")
        menu_command = installed / "menu-router"
        menu_command.symlink_to("/usr/bin/echo")
        quoted.write_text(remaining.read_text().replace("/usr/bin/echo router", f"{menu_command.name} menu"))
        # After withdrawal the system index can serve both generic
        # openers while GIO keeps using the quoted image in the user row.
        chosen = applications / target.name
        restricted = applications / "unrelated"
        for image, order, blocked in (
            (generated, f"{launcher.name};{generated.name};{remaining.name};", False),
            (chosen, f"{chosen.name};{launcher.name};", False),
            (chosen, f"{chosen.name};{launcher.name};{remaining.name};", True),
        ):
            if image == generated:
                image.symlink_to(target)
            else:
                image.write_bytes(target.read_bytes())
            cache.write_text(f"[MIME Cache]\n{mime}={order}\n")
            if blocked:
                restricted.mkdir(mode=0)
            try:
                links.restart_for_registration()
            finally:
                if blocked:
                    restricted.rmdir()
            links.expect_handler(image.name)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("Package removal displaced the quoted image in GIO")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "menu openclaw://dashboard":
                raise RuntimeError("The system router did not receive the URL")
            if launcher.name in cache.read_text() or preferences.read_bytes() != only_package:
                raise RuntimeError("Package withdrawal changed preferences or kept the package")
            image.unlink()
        # Restart outside the other menu. Its command can disappear
        # during startup and return before the next link is opened.
        menu_entry = installed / "menu-entry.desktop"
        away = installed / "disconnected"
        quoted.rename(menu_entry)
        quoted.symlink_to(menu_entry)
        # A menu can resolve a bare filename through a directory symlink.
        # Reconnect the volume while the registering app is still running.
        volume = installed / "menu-volume"
        folder = volume / "apps"
        folder.mkdir(parents=True)
        mount = applications / "menu-drive"
        mount.symlink_to(folder)
        mount_id = mount.lstat().st_ino
        portable = mount / "portable.desktop"
        portable.write_bytes(menu_entry.read_bytes())
        for active, outage in product(("", "xfce-"), (None, menu_command, menu_entry, volume)):
            other = "" if active else "xfce-"
            recipient = portable if outage == volume else quoted
            for prefix, handler in ((active, launcher), (other, recipient)):
                system_index.with_name(prefix + system_index.name).write_text(
                    f"[MIME Cache]\n{mime}={handler.name};\n"
                )
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
            unchanged = {
                p: p.read_bytes()
                for p in (system_index, menu, quoted, portable, remaining, preferences, local_package)
            }
            for phase in ("before", "after"):
                if phase == "after":
                    os.environ["XDG_MENU_PREFIX"] = active
                    # A file underneath an unmounted volume can also block
                    # resolution of a launcher directory until it returns.
                    covered = outage == volume and not active
                    if outage:
                        outage.rename(away)
                    if covered:
                        volume.touch(exist_ok=False)
                    try:
                        links.restart_for_registration()
                    finally:
                        if covered:
                            volume.unlink()
                        if outage:
                            away.rename(outage)
                    if cache.read_text() != f"[MIME Cache]\n{mime} ={remaining.name};\n":
                        raise RuntimeError("Package withdrawal exposed the shared row to another menu")
                os.environ["XDG_MENU_PREFIX"] = other
                if self.chrome.command("xdg-open", "openclaw://dashboard") != "menu openclaw://dashboard":
                    raise RuntimeError(f"Wrong menu receiver {phase} package removal")
                if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError(f"Wrong GIO receiver {phase} package removal")
            if any(p.read_bytes() != data for p, data in unchanged.items()):
                raise RuntimeError("Package cleanup edited a menu or desktop choice")
            if mount.lstat().st_ino != mount_id or mount.readlink() != folder:
                raise RuntimeError("Package cleanup changed the menu drive link")
        portable.unlink()
        mount.unlink()
        folder.rmdir()
        volume.rmdir()
        # An explicit menu default still receives links even when its
        # association was withdrawn from the shared list.
        explicit = menu.with_name("xfce-defaults.list")
        explicit.write_text(f"[Default Applications]\n{mime}={quoted.name};\n")
        system_index.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        preferences.write_text(f"[Removed Associations]\n{mime}={launcher.name};{quoted.name};\n")
        cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
        os.environ["XDG_MENU_PREFIX"] = ""
        links.restart_for_registration()
        os.environ["XDG_MENU_PREFIX"] = "xfce-"
        if self.chrome.command("xdg-open", "openclaw://dashboard") != "menu openclaw://dashboard":
            raise RuntimeError("Association cleanup replaced the explicit XFCE default")
        explicit.unlink()
        preferences.write_bytes(only_package)
        # Expanding only the name or icon prevents generic xdg-open
        # from appending the URL. Release the working router for both menus.
        original = quoted.read_text()
        menu.write_text(f"[MIME Cache]\n{mime}={quoted.name};\n")
        for field in ("%c", "%i"):
            quoted.write_text(original.replace("menu %u", f"menu {field}"))
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
            os.environ["XDG_MENU_PREFIX"] = ""
            if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                raise RuntimeError("Expected the withdrawn package to lead the plain menu")
            unchanged = {
                p: p.read_bytes() for p in (preferences, system_index, menu, quoted, remaining, local_package)
            }
            links.restart_for_registration()
            if cache.read_text() != f"[MIME Cache]\n{mime}={remaining.name};\n":
                raise RuntimeError("A menu command without a URL kept the surviving router hidden")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("The surviving shared router did not receive the full URL")
            if any(p.read_bytes() != data for p, data in unchanged.items()):
                raise RuntimeError("Recovering the router edited a menu or saved choice")
        # The opener can use a different locale from the registering app.
        # A sibling with the same filename may be first for only one client.
        drive = applications / "m-drive"
        drive.mkdir()
        remote = drive / quoted.name
        quoted.rename(remote)
        menu_entry.write_text(original)
        for names in (
            ("a-viewer",),
            ("z-viewer",),
            ("Z-viewer",),
            ("aa-viewer",),
            ("Z-previewer", "a-viewer"),
        ):
            viewers = [applications / name for name in names]
            for viewer in viewers:
                viewer.mkdir()
                (viewer / quoted.name).write_text(original.replace("menu %u", "menu %c"))
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
            os.environ["XDG_MENU_PREFIX"] = "xfce-"
            before = self.chrome.command("xdg-open", "openclaw://dashboard")
            os.environ["XDG_MENU_PREFIX"] = ""
            menu_entry.rename(away)
            try:
                links.restart_for_registration()
            finally:
                away.rename(menu_entry)
            os.environ["XDG_MENU_PREFIX"] = "xfce-"
            if self.chrome.command("xdg-open", "openclaw://dashboard") != before:
                raise RuntimeError("A shadowed menu launcher changed the receiver")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A nested menu choice displaced the shared GIO router")
            for viewer in viewers:
                (viewer / quoted.name).unlink()
                viewer.rmdir()
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "menu openclaw://dashboard":
                raise RuntimeError("A sibling displaced the returning menu router")
        # A parent, unlike a sibling, always wins. Its name-only command
        # prevents the nested copy from forwarding a URL on any client.
        menu_child = drive / "child"
        menu_child.mkdir()
        remote.rename(menu_child / quoted.name)
        remote.write_text(remaining.read_text().replace("router %u", "menu %c"))
        cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
        os.environ["XDG_MENU_PREFIX"] = ""
        # A local loop cannot be a disconnected directory, even when a
        # hidden peer is absent from the desktop opener's directory glob.
        loop = applications / "obsolete.desktop"
        loop.symlink_to(loop.name)
        obsolete = applications / "obsolete"
        peer = applications / ".obsolete"
        obsolete.symlink_to(peer.name)
        peer.symlink_to(obsolete.name)
        # Linux can still open the visible peer through 40 symlinks.
        # One extra hop must not turn that same directory into an outage.
        chain = [applications / "old-drive", applications / "peer"]
        chain.extend(installed / f"hop-{i}" for i in range(39))
        for link, next_hop in zip(chain, chain[1:] + [drive], strict=True):
            link.symlink_to(next_hop)
        if chain[0].is_dir() or not chain[1].samefile(drive):
            raise RuntimeError("The directory aliases did not straddle the Linux symlink limit")
        menu_entry.rename(away)
        try:
            links.restart_for_registration()
        finally:
            away.rename(menu_entry)
        if cache.read_text() != f"[MIME Cache]\n{mime}={remaining.name};\n":
            raise RuntimeError("A local alias kept the shared router hidden")
        for prefix in ("", "xfce-"):
            os.environ["XDG_MENU_PREFIX"] = prefix
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("An unreachable menu command kept the shared router hidden")
        loop.unlink()
        obsolete.unlink()
        peer.unlink()
        for link in chain:
            link.unlink()
        # 1.1.3 stops at the quoted local copy. On 1.2.1 a file-only
        # sibling cannot bypass the name-only command to reach the system.
        (menu_child / quoted.name).rename(quoted)
        menu_child.rmdir()
        menu_copy = applications / quoted.name
        menu_copy.write_text(original.replace(menu_command.name, '"/usr/bin/echo"'))
        file_sibling = applications / "z-files"
        file_sibling.mkdir()
        (file_sibling / quoted.name).write_text(remaining.read_text().replace("router %u", "files %f"))
        cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
        os.environ["XDG_MENU_PREFIX"] = ""
        links.restart_for_registration()
        for prefix in ("", "xfce-"):
            os.environ["XDG_MENU_PREFIX"] = prefix
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A file-only sibling hid the usable router")

        def menu_result():
            os.environ["XDG_MENU_PREFIX"] = "xfce-"
            result = subprocess.run(["xdg-open", "openclaw://dashboard"], capture_output=True, timeout=10)
            return result.returncode, result.stdout.strip()

        # Only the registering app has this viewer on PATH. Other clients
        # can skip it and reach the menu router in the system directory.
        local_viewer = drive / "registration-only-viewer"
        local_viewer.symlink_to("/usr/bin/echo")
        remote.write_text(original.replace(f"{menu_command.name} menu %u", f"{local_viewer.name} %c"))
        client_path = os.environ["PATH"]
        file_child = file_sibling / "child"
        for startup_path in (f"{drive}:{client_path}", client_path):
            if startup_path == client_path:
                # 1.2.1 finds echo and skips the name-only command in child.
                remote.unlink()
                file_child.mkdir()
                files_command = original.replace(f"{menu_command.name} menu %u", "echo files %f")
                (file_sibling / quoted.name).write_text(files_command)
                (file_child / quoted.name).write_text(remaining.read_text().replace("router %u", "viewer %c"))
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{remaining.name};\n")
            expected_menu = menu_result()
            # Older xdg-utils stops at the quoted command.
            if expected_menu not in ((4, b""), (0, b"menu openclaw://dashboard")):
                raise RuntimeError("Unexpected menu result before changing PATH")
            os.environ["XDG_MENU_PREFIX"] = ""
            os.environ["PATH"] = startup_path
            try:
                links.restart_for_registration()
            finally:
                os.environ["PATH"] = client_path
            if cache.read_text() != f"[MIME Cache]\n{mime} ={remaining.name};\n":
                raise RuntimeError("Startup PATH displaced the menu router")
            if menu_result() != expected_menu:
                raise RuntimeError("Changing PATH changed the menu receiver")
        local_viewer.unlink()
        (file_child / quoted.name).unlink()
        file_child.rmdir()
        (file_sibling / quoted.name).unlink()
        file_sibling.rmdir()
        menu_copy.unlink()
        quoted.unlink()
        drive.rmdir()
        self.record("restart preserves the other menu and the shared GIO handler")
        if old_prefix is None:
            del os.environ["XDG_MENU_PREFIX"]
        else:
            os.environ["XDG_MENU_PREFIX"] = old_prefix
        menu.unlink()
        menu_entry.unlink()
        menu_command.unlink()
        target.unlink()
        # GIO calls Open on an activatable service even without Exec.
        # A bare command can serve generic XDG but drops the URI in GIO.
        service = applications / "org.example.Router.desktop"
        service.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nDBusActivatable=true\nMimeType={mime};\n"
        )
        system_index.write_text(f"[MIME Cache]\n{mime}={remaining.name};\n")
        cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{service.name};{bare.name};\n")
        links.restart_for_registration()
        links.expect_handler(service.name)
        if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
            raise RuntimeError("The D-Bus choice displaced the generic URL fallback")
        service.unlink()
        system_index.write_bytes(original_index)
        # Since xdg-utils 1.2.1 a missing executable allows the same
        # ID in the next data root to take the URI. A file field can't.
        router = applications / "a-router.desktop"
        system_router = launcher.with_name(router.name)
        router.write_text(remaining.read_text().replace("/usr/bin/echo", "/offline/router"))
        system_router.write_bytes(remaining.read_bytes())
        # Keep the existing first choice in both orders. Version 1.1.3
        # still passes the URI to the file handler but stops at the offline copy.
        for first, last in ((router, files), (files, router), (router, remaining), (files, remaining)):
            cache.write_text(f"[MIME Cache]\n{mime}={first.name};{launcher.name};{last.name};\n")
            links.restart_for_registration()
            if cache.read_text() != f"[MIME Cache]\n{mime}={first.name};{last.name};\n":
                raise RuntimeError("Package cleanup displaced a working generic handler")
            if self.chrome.command("xdg-mime", "query", "default", mime) != first.name:
                raise RuntimeError("A later package removal changed the leading desktop ID")
        system_router.unlink()
        # The user command can return while OpenClaw is still running,
        # even if GIO uses a quoted system copy of the same ID meanwhile.
        first_command = installed / "shared-router"
        first_command.symlink_to("/usr/bin/echo")
        router.write_text(remaining.read_text().replace("/usr/bin/echo router", f"{first_command.name} primary"))
        for shadow in (False, True):
            if shadow:
                command = remaining.read_text().replace("/usr/bin/echo router", f'"{receiver}" copy')
                system_router.write_text(command)
                system_index.write_text(f"[MIME Cache]\n{mime}={remaining.name};\n")
            tail = "" if shadow else f"{remaining.name};"
            cache.write_text(f"[MIME Cache]\n{mime}={router.name};{launcher.name};{tail}\n")
            for phase in ("before", "after"):
                if phase == "after":
                    first_command.unlink()
                    links.restart_for_registration()
                    if shadow:
                        output = self.chrome.command("gio", "open", "openclaw://dashboard")
                        if output != "copy openclaw://dashboard":
                            raise RuntimeError("The temporary GIO route did not reach the system copy")
                    first_command.symlink_to("/usr/bin/echo")
                for opener in (("xdg-open",), ("gio", "open")):
                    if self.chrome.command(*opener, "openclaw://dashboard") != "primary openclaw://dashboard":
                        raise RuntimeError(f"Wrong shared router {phase} removing a later package")
            expected_cache = f"[MIME Cache]\n{mime}={router.name};{tail}\n"
            if cache.read_text() != expected_cache or preferences.read_bytes() != only_package:
                raise RuntimeError("Package cleanup changed the returning router's priority or preferences")
        system_router.unlink()
        system_index.write_bytes(original_index)
        first_command.unlink()
        # A TryExec check can give GIO and generic XDG different working
        # defaults. Removing a later entry should leave both alone.
        router.write_text(remaining.read_text().replace("router %u", "primary %u") + "TryExec=/offline/router\n")
        cache.write_text(f"[MIME Cache]\n{mime}={router.name};{launcher.name};{remaining.name};\n")
        links.restart_for_registration()
        links.expect_handler(remaining.name)
        if self.chrome.command("xdg-open", "openclaw://dashboard") != "primary openclaw://dashboard":
            raise RuntimeError("Package removal displaced a working generic command")
        if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
            raise RuntimeError("Package removal changed the TryExec fallback")
        router.unlink()
        # Both xdg-open versions prefer a readable vendor path when
        # the direct copy is unreadable. GIO may skip both copies.
        vendor = applications / "vendor" / "router.desktop"
        vendor.parent.mkdir()
        vendor.write_text(remaining.read_text().replace("router %u", "vendor %u"))
        direct = applications / "vendor-router.desktop"
        direct.write_bytes(bare.read_bytes())
        direct.chmod(0)
        cache.write_text(f"[MIME Cache]\n{mime}={direct.name};{launcher.name};{remaining.name};\n")
        before = self.chrome.command("gio", "open", "openclaw://dashboard")
        for phase in ("before", "after"):
            if phase == "after":
                links.restart_for_registration()
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "vendor openclaw://dashboard":
                raise RuntimeError(f"Wrong vendor receiver {phase} package removal")
        if self.chrome.command("gio", "open", "openclaw://dashboard") != before:
            raise RuntimeError("Package cleanup displaced the GIO fallback")
        if cache.read_text() != f"[MIME Cache]\n{mime}={direct.name};{remaining.name};\n":
            raise RuntimeError("Deleting a later package entry displaced the vendor launcher")
        direct.unlink()
        vendor.unlink()
        vendor.parent.rmdir()
        # The same priority applies inside a child directory. 1.2.1
        # can skip the quoted commands and use the system copy.
        child = nested / direct.name
        hidden = nested / vendor.relative_to(applications)
        system_copy = launcher.with_name(direct.name)
        direct.write_text(remaining.read_text().replace("/usr/bin/echo router", f'"{receiver}"'))
        child.write_bytes(direct.read_bytes())
        hidden.parent.mkdir()
        hidden.write_text(remaining.read_text().replace("router %u", "ignored %c"))
        system_copy.write_text(remaining.read_text().replace("router %u", "system %u"))
        system_index.write_text(f"[MIME Cache]\n{mime}={remaining.name};\n")
        for mode in (0o700, 0o100):
            cache.write_text(f"[MIME Cache]\n{mime}={direct.name};{launcher.name};{remaining.name};\n")
            nested.chmod(mode)
            try:
                links.restart_for_registration()
                if self.chrome.command("xdg-mime", "query", "default", mime) != direct.name:
                    raise RuntimeError("A shadowed vendor command displaced the selected desktop ID")
                if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("A nested launcher displaced the quoted GIO receiver")
            finally:
                nested.chmod(0o700)
        for entry in (child, hidden, direct, system_copy):
            entry.unlink()
        hidden.parent.rmdir()
        system_index.write_bytes(original_index)
        self.record("restart preserves direct and vendor precedence at both directory levels")
        files.unlink()
        bare.unlink()
        system_bridge.unlink()
        bridge.unlink()
        nested.rmdir()
        receiver.unlink()
        # The package itself can be a symlink to a system launcher.
        local_package.rename(launcher)
        local_package.symlink_to(launcher)
        original = local_package.lstat()
        cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{remaining.name};\n")
        links.restart_for_registration()
        if not os.path.samestat(original, local_package.lstat()) or launcher.read_bytes() != link_package:
            raise RuntimeError("Package removal changed the alias or its destination")
        if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
            raise RuntimeError("Generic XDG still opened the withdrawn package alias")
        # An unrelated stale slot must not revive the same package under
        # a new ID just because the removed ID has left the cache.
        remaining.unlink()
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;\n")
        links.restart_for_registration()
        if generated.exists() or preferences.read_bytes() != only_package:
            raise RuntimeError("A stale index undid removal of the aliased package")
        if not os.path.samestat(original, local_package.lstat()) or launcher.read_bytes() != link_package:
            raise RuntimeError("Stale cache recovery changed the package alias")
        local_package.unlink()
        launcher.rename(local_package)
        system_row = system_index.read_bytes()
        system_index.unlink()
        # Starting from an absolute path while the package is off PATH
        # must not undo a local opt-out by creating another handler.
        preferences.write_bytes(only_package)
        (installed / binary.name).unlink()
        local_package.unlink()
        cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        links.restart_for_registration()
        expect_no_handler()
        if generated.exists() or preferences.read_bytes() != only_package or launcher.name in cache.read_text():
            raise RuntimeError("Uninstalling the package undid its saved removal")
        for contents in (package_bytes, link_package):
            local_package.write_bytes(contents)
            cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
            links.restart_for_registration()
            if generated.exists() or launcher.name in cache.read_text():
                raise RuntimeError("A missing package command revived a withdrawn association")
            if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
                raise RuntimeError("GIO has a default for a withdrawn offline package")
        (installed / binary.name).symlink_to(binary)
        preferences.unlink()
        # Dropping the scheme from a user copy must survive the next
        # launch, when there is no longer a stale index to clean up.
        local_package.write_bytes(link_package.replace(f"{mime};".encode(), b"text/plain;"))
        cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
        for _ in (1, 2):
            links.restart_for_registration()
            expect_no_handler()
            if generated.exists() or preferences.exists():
                raise RuntimeError("Startup registered an alias for a withdrawn package")
        system_index.write_bytes(system_row)
        generated.write_bytes(saved_handler)
        local_package.write_bytes(package_bytes)
        cache.write_bytes(package_cache)
        local_package.rename(launcher)
        self.record("restart repairs a package ahead of an already indexed handler")

        previous, legacy_entry = links.previous, links.legacy_entry
        previous.parent.mkdir()
        shutil.copy2(binary, previous)
        generated.write_text(legacy_entry)
        preferences.write_bytes(single_default)
        links.restart_for_registration(previous)
        # GIO can launch this quoted command. Generic XDG needs the
        # package, so keep the original cacheless declaration intact.
        links.expect_current_handler(previous, declaration=mime)
        if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
            raise RuntimeError("Adopting the quoted native command hid the package")
        # With the package offline, ordinary adoption also restores
        # discovery for desktops that have no index.
        package_binary.unlink()
        cache.write_bytes(package_cache)
        old_entry = links.adopt_previous()
        package_binary.symlink_to(binary)

        # A named native backup can move while the primary is still online.
        remaining.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo router %u\nMimeType={mime};\n"
        )
        # XFCE has its own default. Other desktops still depend on the
        # recorded native command in the shared index after a move.
        preferences.unlink()
        desktop_choice = f"[Default Applications]\n{mime}={remaining.name};\n".encode()
        desktop.write_bytes(desktop_choice)
        shared_index = f"[MIME Cache]\n{mime}={generated.name};\n".encode()
        cache.write_bytes(shared_index)
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        try:
            links.restart_for_registration()
            links.expect_handler(remaining.name)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A shared command repair displaced the active desktop's router")
        finally:
            del os.environ["XDG_CURRENT_DESKTOP"]
        links.expect_current_handler()
        if preferences.exists() or desktop.read_bytes() != desktop_choice or cache.read_bytes() != shared_index:
            raise RuntimeError("Repairing a shared native command changed a desktop choice")
        desktop.unlink()
        package_binary.unlink()
        package_binary.symlink_to("/usr/bin/echo")
        # Tauri did not record Exec. Only the original, absent package
        # path identifies a native backup before its first upgrade.
        packaged = Path("/usr/bin") / binary.name
        if not os.path.lexists(packaged):
            generated.write_text(legacy_entry.replace(str(previous), str(packaged)))
            ordered = f"[Default Applications]\n{mime}={remaining.name};{generated.name};\n".encode()
            preferences.write_bytes(ordered)
            cache.unlink(missing_ok=True)
            links.restart_for_registration()
            links.expect_handler(remaining.name)
            if cache.exists() or preferences.read_bytes() != ordered:
                raise RuntimeError("The first native upgrade took over a saved route")
            inactive = remaining.rename(remaining.with_suffix(".offline"))
            links.expect_current_handler(declaration=mime)
            inactive.rename(remaining)
        # Running the backup in place also proves an unpackaged target.
        # After a move, the saved primary must keep its position.
        shutil.copy2(binary, previous)
        generated.write_text(legacy_entry)
        ordered = f"[Default Applications]\n{mime}={remaining.name};{generated.name};\n".encode()
        preferences.write_bytes(ordered)
        cache.unlink(missing_ok=True)
        links.restart_for_registration(previous)
        if f'X-OpenClaw-Exec="{previous}" %u' not in generated.read_text().splitlines():
            raise RuntimeError("Startup did not adopt the running native backup")
        previous.unlink()
        links.restart_for_registration()
        links.expect_handler(remaining.name)
        if cache.exists() or preferences.read_bytes() != ordered:
            raise RuntimeError("The moved native backup changed a saved route")
        inactive = remaining.rename(remaining.with_suffix(".offline"))
        links.expect_current_handler(declaration=mime)
        inactive.rename(remaining)
        for primary, prefix, cached in ((remaining, "router ", True), (launcher, "", True), (launcher, "", False)):
            launcher.write_bytes(link_package)
            generated.write_text(old_entry)
            order = f"{mime}={primary.name};{generated.name};\n"
            ordered = f"[Default Applications]\n{order}".encode()
            preferences.write_bytes(ordered)
            indexed = f"[MIME Cache]\n{order}".encode() if cached else None
            if indexed is not None:
                cache.write_bytes(indexed)
            else:
                cache.unlink(missing_ok=True)
            links.restart_for_registration()
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != prefix + "openclaw://dashboard":
                    raise RuntimeError("Updating the native backup displaced the primary")
            if preferences.read_bytes() != ordered or (cache.read_bytes() if cache.exists() else None) != indexed:
                raise RuntimeError("Updating the native backup reordered desktop handlers")
            primary.unlink()
            links.expect_current_handler()
        launcher.write_bytes(package_bytes)
        package_binary.unlink()
        package_binary.symlink_to(binary)

        # Without qtxdg-mat on LXQt, xdg-utils exits 3. Indexing the launcher
        # still makes links work for GIO without writing a default.
        unavailable = installed / "xdg-mime"
        attempted = installed / "default-write"
        unavailable.write_bytes(links.failed_query)
        unavailable.chmod(0o700)
        generated.unlink()
        cache.unlink(missing_ok=True)
        preferences.unlink(missing_ok=True)
        os.environ["XDG_DATA_DIRS"] = system_data
        # A route discovered by scanning declarations can be invisible
        # to GIO. Don't index ahead of it while the query is unavailable.
        unindexed = applications / "unindexed.desktop"
        unindexed.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=echo %u\nMimeType={mime};\n"
        )
        links.restart_for_registration()
        if generated.exists() or cache.exists() or preferences.exists() or attempted.exists():
            raise RuntimeError("A failed query displaced a cacheless router")
        partial = legacy_entry.replace(str(previous), str(binary)).encode()
        generated.write_bytes(partial)
        links.restart_for_registration()
        if generated.read_bytes() != partial:
            raise RuntimeError("A failed query was mistaken for a named native backup")
        if cache.exists() or preferences.exists() or attempted.exists():
            raise RuntimeError("A partial installation displaced a cacheless router")
        generated.write_text(old_entry)
        links.restart_for_registration()
        if not any(line in generated.read_text().splitlines() for line in (f'Exec="{binary}" %u', f"Exec={binary} %u")):
            raise RuntimeError("The moved native handler kept its missing executable")
        if cache.exists() or preferences.exists() or attempted.exists():
            raise RuntimeError("Repairing a recorded native command displaced the cacheless router")
        generated.unlink()
        unindexed.unlink()
        links.restart_for_registration()
        links.expect_current_handler()
        if preferences.exists() or attempted.exists():
            raise RuntimeError("A failed query was treated as an unassigned scheme")
        # A resolver trapped in cacheless discovery must not hold up the
        # panel. It can leave partial output before it stops responding.
        started = installed / "query-started"
        finished = installed / "query-finished"
        # With the shorter budget a one-second resolution must stop.
        # The long budget lets a real child outlive the old fixed limit.
        for ms, delay, completes in ((None, 6, False), (1000, 1, False), (10000, 2.5, True), (0, 1, True)):
            if ms is not None:
                os.environ["OPENCLAW_TIMEOUTS"] = json.dumps({"desktop.linux-link-lookup": ms})
            started.unlink(missing_ok=True)
            finished.unlink(missing_ok=True)
            unavailable.write_text(
                '#!/bin/sh\ntouch "$HOME/installed/query-started"\necho stale.desktop\n'
                f'sleep {delay}\ntouch "$HOME/installed/query-finished"\nexit 3\n'
            )
            generated.unlink()
            cache.unlink()
            links.restart_for_registration()
            links.expect_current_handler()
            os.environ.pop("OPENCLAW_TIMEOUTS", None)
            available = bool(shutil.which("timeout"))
            if started.exists() != available or finished.exists() != (available and completes) or preferences.exists():
                raise RuntimeError(f"Desktop lookup failed with a {ms!r} ms budget")
        unavailable.write_bytes(links.failed_query)
        os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
        cache.unlink(missing_ok=True)
        generated.write_text(old_entry)
        preferences.write_bytes(single_default)
        links.restart_for_registration()
        links.expect_current_handler()
        if preferences.read_bytes() != single_default or attempted.exists():
            raise RuntimeError("Repair attempted a default write without a working query")

        # With no resolver or live handler, the cache still says which
        # router takes precedence outside LXQt when its drive returns.
        os.environ["XDG_DATA_DIRS"] = system_data
        os.environ["XDG_CURRENT_DESKTOP"] = "LXQt"
        desktop = preferences.rename(preferences.with_name("lxqt-mimeapps.list"))
        router = applications / "z-router.desktop"
        router.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=returning-router %u\nMimeType={mime};\n"
        )
        cache.write_text(f"[MIME Cache]\n{mime}={router.name};\n")
        generated.write_text(old_entry)
        links.restart_for_registration()
        links.expect_current_handler(declaration="")
        command = installed / "returning-router"
        command.symlink_to("/usr/bin/echo")
        links.expect_current_handler(declaration="")
        del os.environ["XDG_CURRENT_DESKTOP"]
        links.expect_handler(router.name)
        if preferences.exists() or desktop.read_bytes() != single_default or attempted.exists():
            raise RuntimeError("Restoring the LXQt selection changed a saved preference")
        desktop.unlink()
        command.unlink()
        os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
        self.record("restart leaves the shared index in order when all routers are offline")

        # Without a query backend GIO can skip an offline router and
        # land on a legacy package in either the system or user index.
        generated.write_text(old_entry)
        cache.write_text(f"[MIME Cache]\n{mime}={router.name};\n")
        links.expect_handler(launcher.name)
        links.restart_for_registration()
        links.expect_current_handler()
        command.symlink_to("/usr/bin/echo")
        links.expect_handler(router.name)
        if preferences.exists() or attempted.exists():
            raise RuntimeError("Indexing beside a system package attempted a default write")
        command.unlink()
        router.unlink()
        self.record("restart restores the shared router ahead of a legacy system package")

        local_package = launcher.rename(applications / launcher.name)
        cache.write_text(f"[MIME Cache]\n{mime}=offline.desktop;{launcher.name};{generated.name};\n")
        links.expect_handler(launcher.name)
        links.restart_for_registration()
        links.expect_current_handler()
        if f"{mime}=offline.desktop;{generated.name};{launcher.name};" not in cache.read_text().splitlines():
            raise RuntimeError("The offline router lost its priority")
        local_package.rename(launcher)

        generic = f"[Default Applications]\n{mime}={launcher.name};\n".encode()
        links.write_launcher(f"{binary.name} %u")
        secondary = applications / "secondary.desktop"
        secondary.write_text(f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo %u\nMimeType={mime};\n")
        for alternative in (secondary, launcher):
            generated.write_text(old_entry)
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};{alternative.name};\n")
            links.expect_handler(alternative.name)
            links.restart_for_registration()
            links.expect_current_handler()
            if preferences.exists() or attempted.exists():
                raise RuntimeError("Repairing the missing first command attempted a default write")
        self.record("restart restores cached link delivery without a query backend")

        # The routers mask the stale association until both go offline.
        # A full rebuild would switch the default by sorting them.
        other = applications / "a-router.desktop"
        other.write_bytes(secondary.read_bytes())
        generated.write_bytes(opted_out)
        cache.write_text(f"[MIME Cache]\n{mime}={secondary.name};{other.name};{generated.name};\n")
        links.expect_handler(secondary.name)
        links.restart_for_registration()
        links.expect_handler(secondary.name)
        if generated.read_bytes() != opted_out or preferences.exists() or attempted.exists():
            raise RuntimeError("A failed query overwrote a removed association or a preference")
        if f"{mime}={secondary.name};{other.name};" not in cache.read_text().splitlines():
            raise RuntimeError("Removing a stale fallback changed the remaining router order")
        other.unlink()
        secondary.unlink()
        cache.write_text(f"[MIME Cache]\n{mime}={generated.name};{launcher.name};\n")
        self.record("restart drops a removed fallback even without a query backend")

        preferences.write_bytes(single_default)
        os.environ["XDG_CURRENT_DESKTOP"] = "LXQt"
        desktop = preferences.with_name("lxqt-mimeapps.list")
        offline_choice = f"[Default Applications]\n{mime}=disconnected.desktop;\n".encode()
        desktop.write_bytes(offline_choice)
        lower = launcher.with_name("mimeapps.list")
        lower.write_bytes(generic)
        generated.write_text(old_entry)
        links.expect_handler(launcher.name)
        links.restart_for_registration()
        links.expect_handler(launcher.name)
        if generated.read_text() != old_entry or attempted.exists() or preferences.read_bytes() != single_default:
            raise RuntimeError("Missing query backend displaced a working explicit fallback")
        if desktop.read_bytes() != offline_choice or lower.read_bytes() != generic:
            raise RuntimeError("Fallback changed a desktop or package preference")
        desktop.unlink()
        lower.unlink()
        self.record("restart keeps an explicit fallback behind an offline first choice")

        preferences.write_bytes(generic)
        # The existing shared slot leads the index. The explicit generic
        # preference must still win outside each desktop after repair.
        listed = cache.read_bytes()
        for session in ("LXQt", "XFCE"):
            if session == "XFCE":
                unavailable.unlink()
            generated.write_text(old_entry)
            backend = preferences.with_name(f"{session.lower()}-mimeapps.list")
            backend.write_bytes(single_default)
            os.environ["XDG_CURRENT_DESKTOP"] = session
            links.expect_handler(launcher.name)
            if session == "XFCE" and self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                raise RuntimeError("XDG did not fall through to the generic default")
            links.restart_for_registration()
            links.expect_current_handler()
            if cache.read_bytes() != listed:
                raise RuntimeError("The desktop-specific repair changed a shared index slot")
            if session == "XFCE" and self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("XDG did not recover the desktop-specific first choice")
            if preferences.read_bytes() != generic or backend.read_bytes() != single_default or attempted.exists():
                raise RuntimeError("Launcher repair changed a desktop or generic preference")
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_handler(launcher.name)
            if session == "XFCE" and self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                raise RuntimeError("The repaired shared slot displaced the explicit generic default")
            backend.unlink()
        preferences.write_bytes(single_default)
        links.write_launcher(binary.name)
        self.record("restart restores the desktop choice with a working or unavailable XDG query")

        preferences.unlink()
        os.environ["XDG_DATA_DIRS"] = system_data
        # A system router can defer restoring a wrapper's user cache slot.
        # Removing the router on a later login must not strand the wrapper.
        custom = legacy_entry.replace(f'"{previous}"', "/usr/bin/echo --profile mine")
        generated.write_text(custom)
        preferences.write_bytes(removed)
        cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
        links.restart_for_registration()
        expect_no_handler()
        withdrawn = generated.read_bytes()
        preferences.unlink()
        cache.unlink()
        system_router = alternate / "system-router.desktop"
        system_router.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo router %u\nMimeType={mime};\n"
        )
        system_cache = alternate / "mimeinfo.cache"
        system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
        shared = f"[MIME Cache]\n{mime}=missing.desktop;\n".encode()
        cache.write_bytes(shared)
        links.restart_for_registration()
        if generated.read_bytes() != withdrawn or cache.read_bytes() != shared:
            raise RuntimeError("Restoring a wrapper ahead of a system router changed the user index")
        if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
            raise RuntimeError("GIO skipped the offline user entry and launched the restored wrapper")
        cache.unlink()
        links.restart_for_registration()
        links.expect_handler(system_router.name)
        if generated.read_bytes() != withdrawn or cache.exists():
            raise RuntimeError("Restoring the wrapper displaced a working system router")
        # A desktop can select the wrapper while other desktops continue
        # using the implicit router, including after the next reindex.
        desktop = preferences.with_name("xfce-mimeapps.list")
        desktop.write_bytes(single_default)
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        links.restart_for_registration()
        if self.chrome.command("gio", "open", "openclaw://dashboard") != "--profile mine openclaw://dashboard":
            raise RuntimeError("XFCE lost its selected wrapper")
        del os.environ["XDG_CURRENT_DESKTOP"]
        if desktop.read_bytes() != single_default or generated.read_bytes() != withdrawn:
            raise RuntimeError("A desktop-only selection restored a shared association")
        # Generic XDG skips a quoted executable and sees a different
        # saved router. GIO's XFCE choice is still local to XFCE.
        quoted = Path.home() / "Wrapper program"
        quoted.symlink_to("/usr/bin/echo")
        legacy = alternate / "defaults.list"
        legacy.write_text(f"[Default Applications]\n{mime}={system_router.name};\n")
        spaced = withdrawn.replace(b"/usr/bin/echo", f'"{quoted}"'.encode())
        generated.write_bytes(spaced)
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        links.expect_handler(generated.name)
        if self.chrome.command("xdg-mime", "query", "default", mime) != system_router.name:
            raise RuntimeError("Expected GIO and generic XDG to disagree about the quoted wrapper")
        links.restart_for_registration()
        del os.environ["XDG_CURRENT_DESKTOP"]
        if generated.read_bytes() != spaced or desktop.read_bytes() != single_default:
            raise RuntimeError("A conflicting XFCE choice changed shared discovery")
        desktop.unlink()
        if shutil.which("update-desktop-database"):
            self.chrome.command("update-desktop-database", str(applications))
            links.expect_handler(system_router.name)
        for opener in (("xdg-open",), ("gio", "open")):
            if self.chrome.command(*opener, "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A desktop database rebuild displaced the system router")
        legacy.unlink()
        quoted.unlink()
        generated.write_bytes(withdrawn)
        system_router.unlink()
        system_cache.unlink()
        links.restart_for_registration()
        links.expect_handler(generated.name)
        if preferences.exists() or generated.read_text() != custom:
            raise RuntimeError("Rediscovering a custom launcher changed its command or settings")
        for opener in (("xdg-open",), ("gio", "open")):
            if self.chrome.command(*opener, "openclaw://dashboard") != "--profile mine openclaw://dashboard":
                raise RuntimeError("The re-enabled wrapper did not receive its arguments and URL")
        self.record("restart rediscovers a custom handler after a system router disappears")

        cache.unlink()
        fallback = f"[Default Applications]\n{mime}=missing.desktop;{generated.name};\n".encode()
        for stale in (False, True):
            if stale:
                system_cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;\n")
            generated.write_bytes(withdrawn)
            preferences.write_bytes(fallback)
            links.restart_for_registration()
            if preferences.read_bytes() != fallback or generated.read_text() != custom:
                raise RuntimeError("Restoring a named backup changed the saved order or its command")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "--profile mine openclaw://dashboard":
                    raise RuntimeError("The re-enabled backup did not receive its arguments and URL")
            preferences.unlink()
            if not stale:
                cache.unlink(missing_ok=True)
        viewer = alternate / "viewer.list"
        viewer.write_text("[Default Applications]\nimage/jpeg=viewer.desktop;\n")
        menu = alternate / "kde-defaults.list"
        menu.symlink_to(viewer.name)
        for index in ("system", "user", "lower"):
            cache.unlink(missing_ok=True)
            if index == "user":
                implicit = applications / "next.desktop"
                implicit.write_text(
                    f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo other %u\nMimeType={mime};\n"
                )
                cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;next.desktop;{generated.name};\n")
            generated.write_text(old_entry)
            if index == "lower":
                preferences.write_text(f"[Default Applications]\n{mime}=earlier.desktop;\n")
                lower = applications / "mimeapps.list"
                lower.write_bytes(fallback)
            else:
                preferences.write_bytes(fallback)
            if index == "user":
                links.expect_handler(implicit.name)
            links.restart_for_registration()
            links.expect_current_handler()
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("A stale index masked the returning backup on first launch")
            if index == "user":
                if f"{mime}={generated.name};next.desktop;" not in cache.read_text().splitlines():
                    raise RuntimeError("Repairing a named backup lost the surviving fallback")
                preferences.write_bytes(removed)
                links.restart_for_registration()
                links.expect_handler(implicit.name)
                for opener in (("xdg-open",), ("gio", "open")):
                    if self.chrome.command(*opener, "openclaw://dashboard") != "other openclaw://dashboard":
                        raise RuntimeError("The surviving named fallback missed the URL after opt-out")
                implicit.unlink()
            if index == "lower":
                if lower.read_bytes() != fallback:
                    raise RuntimeError("Restoring the lower backup changed its preference")
                lower.unlink()
            preferences.unlink()
        menu.unlink()
        viewer.unlink()
        system_cache.unlink()

        router = applications / "z-router.desktop"
        alternate_router = applications / "a-router.desktop"
        router.write_text(
            f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo router %u\nMimeType={mime};\n"
        )
        # Run the real app from Tauri's mount layout with a separate URL
        # receiver as the outer image. The test needs neither FUSE nor a bundle.
        mount = Path(os.environ["TMPDIR"]) / ".mount_OpenClaw"
        inner = mount / "usr/bin" / binary.name
        inner.parent.mkdir(parents=True)
        shutil.copy2(binary, inner)
        outer = Path.home() / "OpenClaw.AppImage"
        shutil.copy2("/usr/bin/echo", outer)
        wrapper = previous.with_name("OpenClaw.AppImage")
        selected = legacy_entry.replace(str(previous), str(wrapper))
        generated.write_text(selected)
        preferences.write_bytes(single_default)
        os.environ.update(APPIMAGE=str(outer), APPDIR=str(mount))
        try:
            links.restart_for_registration(inner)
            if generated.read_text() != selected or preferences.read_bytes() != single_default:
                raise RuntimeError("Another AppImage replaced a disconnected wrapper")
            wrapper.write_text('#!/bin/sh\nprintf "wrapper %s\\n" "$@"\n')
            wrapper.chmod(0o700)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "wrapper openclaw://dashboard":
                raise RuntimeError("The returning wrapper did not receive its URL")
            wrapper.unlink()
            generated.unlink()
            # GIO reads this preference. Generic xdg-mime needs the
            # system index, which a new user cache would outrank.
            cache.unlink(missing_ok=True)
            system_router = router.rename(alternate / router.name)
            system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
            # A quoted path works in GIO. Generic XDG already delivers
            # through the system index or through its cacheless scan.
            spaced_image = outer.rename(outer.with_name("Selected image.AppImage"))
            os.environ["APPIMAGE"] = str(spaced_image)
            # GIO uses the quoted image. Generic 1.2.1 can still pass
            # the link to a lower copy of that ID, unlike a file fallback.
            saved = f"[Default Applications]\n{mime} ={generated.name};\n"
            preferences.write_text(saved)
            generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
            direct = system_router.read_text()
            lower_copy = alternate / generated.name
            lower_copy.write_text(direct)
            system_router.write_text(direct.replace("router %u", "file %f"))
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
            links.restart_for_registration(inner)
            links.expect_handler(generated.name)
            if preferences.read_text() != saved or self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("The file fallback displaced a working copy of the selected ID")
            lower_copy.unlink()
            # Generic 1.2.1 skips a missing nested command and can reach
            # its sibling even when neither advertises this scheme.
            online = applications / "a-live" / generated.name
            offline = applications / "z-offline" / generated.name
            online.parent.mkdir()
            offline.parent.mkdir()
            online.write_text(direct.replace(mime, "text/plain"))
            offline.write_text(online.read_text().replace("/usr/bin/echo", "/offline/router"))
            generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
            links.restart_for_registration(inner)
            links.expect_handler(generated.name)
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("An offline sibling displaced a working nested command")
            generated.unlink()
            preferences.unlink()
            links.restart_for_registration(inner)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("The missing direct file hid a working nested receiver")
            for entry in (online, offline):
                entry.unlink()
                entry.parent.rmdir()
            system_router.write_text(direct)
            cache.unlink()
            # The hidden user row serves GIO outside XFCE. Moving a
            # fallback to its front cannot help either generic opener.
            desktop.write_bytes(single_default)
            alternate_router.write_text(direct.replace("router %u", "local %u"))
            generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
            hidden = f"[MIME Cache]\n{mime} ={generated.name};{alternate_router.name};\n"
            cache.write_text(hidden)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_handler(generated.name)
            if desktop.read_bytes() != single_default or cache.read_text() != hidden:
                raise RuntimeError("An XFCE-only restart reordered a shared GIO choice")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The quoted image lost its shared URL")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A hidden user row displaced the system router")
            alternate_router.unlink()
            generated.unlink()
            cache.unlink()
            desktop.unlink()
            # Legacy packages without %u still receive URLs in generic
            # XDG. A quoted image must not take the package's working slot.
            package_binary.unlink()
            package_binary.symlink_to("/usr/bin/echo")
            legacy_package = alternate / launcher.name
            legacy_package.write_bytes(package_bytes)
            system_cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
            preferences.write_bytes(single_default)
            generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
            links.restart_for_registration(inner)
            links.expect_handler(generated.name)
            if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                raise RuntimeError("A newly indexed image hid the legacy package")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The legacy package did not receive the URL")
            # Withdraw that package without masking the router that
            # generic openers find by scanning desktop declarations.
            legacy_package.rename(local_package)
            system_cache.unlink()
            system_router.write_text(direct + "InitialPreference=10\n")
            preferences.write_bytes(only_package)
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{generated.name};\n")
            links.restart_for_registration(inner)
            links.expect_handler(generated.name)
            if cache.read_text() != f"[MIME Cache]\n{mime} ={generated.name};\n":
                raise RuntimeError("Package removal exposed the hidden image")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("Package removal masked the unindexed router")
            # The same router can be specific to XFCE while the shared
            # scan still selects the package the user removed.
            local_package.write_bytes(package_bytes + b"\nInitialPreference=20\n")
            cache.write_text(f"[MIME Cache]\n{mime} ={launcher.name};{generated.name};\n")
            desktop.write_text(f"[Default Applications]\n{mime}={system_router.name};\n")
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            links.expect_handler(system_router.name)
            del os.environ["XDG_CURRENT_DESKTOP"]
            if self.chrome.command("xdg-mime", "query", "default", mime) == launcher.name:
                raise RuntimeError("An XFCE-only choice left the removed package active elsewhere")
            desktop.unlink()
            local_package.write_bytes(package_bytes)
            preferences.unlink()
            cache.unlink()
            generated.unlink()
            local_package.rename(legacy_package)
            system_router.write_text(direct)
            system_cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};\n")
            # The package name resolves to a different command for
            # generic XDG. That command consumes the name but no URL.
            nested.mkdir()
            shadow = nested / launcher.name
            shadow.write_text(direct.replace("router %u", "viewer %c").replace(mime, "text/plain"))
            lower_copy.write_text(direct)
            generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
            links.restart_for_registration(inner)
            links.expect_handler(generated.name)
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("A shadowed package displaced the selected desktop ID")
            lower_copy.unlink()
            shadow.unlink()
            nested.rmdir()
            generated.unlink()
            cache.unlink()
            for leader in ("no-query", None, "missing-launcher", generated.name, "deleted.desktop"):
                if leader == "no-query":
                    # A fresh install with just the indexed legacy package.
                    standby = system_router.rename(system_router.with_suffix(".offline"))
                    unavailable.write_text("#!/bin/sh\nexit 3\n")
                    unavailable.chmod(0o700)
                elif leader == "missing-launcher":
                    # Keep the GIO-only row left by the first launch.
                    generated.unlink()
                elif leader:
                    if leader != generated.name:
                        generated.unlink()
                    cache.write_text(f"[MIME Cache]\n{mime}={leader};\n")
                links.restart_for_registration(inner)
                if leader == "no-query":
                    unavailable.unlink()
                    standby.rename(system_router)
                links.expect_current_handler(spaced_image, declaration=mime)
                if preferences.exists() or self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                    raise RuntimeError("Adding the GIO handler displaced the system package")
                for opener in (("xdg-open",), ("gio", "open")):
                    if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                        raise RuntimeError("The old package or quoted image dropped the URL")
                if leader == "no-query":
                    generated.unlink()
                    cache.unlink()
            generated.unlink()
            cache.unlink()
            legacy_package.rename(local_package)
            system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
            original = f"[MIME Cache]\n{mime}={launcher.name};{router.name};\n"
            cache.write_text(original)
            links.restart_for_registration(inner)
            if cache.read_text() != original or self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("A quoted image displaced a working legacy package")
            # The other order also needs the package when generic XDG
            # cannot launch the selected image from its quoted path.
            preferences.write_bytes(single_default)
            local_package.write_bytes(link_package)
            generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};{launcher.name};\n")
            links.restart_for_registration(inner)
            links.expect_current_handler(spaced_image, declaration=mime)
            if preferences.read_bytes() != single_default or local_package.read_bytes() != link_package:
                raise RuntimeError("Using the package fallback changed the saved choice or launcher")
            if self.chrome.command("xdg-mime", "query", "default", mime) != launcher.name:
                raise RuntimeError("The quoted choice masked the installed package")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The installed package lost the URL")
            cache.unlink()
            local_package.unlink()
            package_binary.unlink()
            package_binary.symlink_to(binary)
            for indexed in (True, False):
                if not indexed:
                    system_cache.unlink()
                generated.write_text(legacy_entry.replace(str(previous), str(spaced_image)))
                links.restart_for_registration(inner)
                links.expect_current_handler(spaced_image, declaration=mime)
                if cache.exists() or self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("A quoted choice masked the working system router")
                generated.unlink()
            spaced_image.rename(outer)
            os.environ["APPIMAGE"] = str(outer)
            system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
            spaced = f"[Default Applications]\n{mime} ={system_router.name};\n".encode()
            preferences.write_bytes(spaced)
            links.restart_for_registration(inner)
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("A new user index displaced the saved system router")
            if preferences.read_bytes() != spaced or cache.exists():
                raise RuntimeError("Startup changed the saved system route")
            # A new user cache can outrank a named backup when old
            # xdg-mime skips the rest of the list during an outage.
            ordered = f"[Default Applications]\n{mime}={system_router.name};backup.desktop;\n".encode()
            preferences.write_bytes(ordered)
            links.restart_for_registration(inner)
            if preferences.read_bytes() != ordered or generated.exists() or cache.exists():
                raise RuntimeError("A fresh image changed discovery ahead of a saved backup")
            backup = alternate / "backup.desktop"
            backup_entry = (
                f"[Desktop Entry]\nType=Application\nName=Backup\nExec=/usr/bin/echo backup %u\nMimeType={mime};\n"
            )
            backup.write_text(backup_entry)
            primary = f"[Default Applications]\n{mime}={system_router.name};\n".encode()
            preferences.write_bytes(primary)
            system_cache.write_text(f"[MIME Cache]\n{mime}={backup.name};{system_router.name};\n")
            links.restart_for_registration(inner)
            if generated.exists() or cache.exists() or preferences.read_bytes() != primary:
                raise RuntimeError("A new AppImage changed discovery ahead of an indexed system backup")
            hidden = backup.rename(backup.with_suffix(".offline"))
            links.restart_for_registration(inner)
            hidden.rename(backup)
            if generated.exists() or cache.exists():
                raise RuntimeError("A temporarily missing launcher lost its indexed backup slot")
            # GIO omits the backup while its executable is disconnected.
            program = Path.home() / "backup-program"
            backup.write_text(backup_entry.replace("/usr/bin/echo", str(program)))
            links.restart_for_registration(inner)
            if generated.exists() or cache.exists():
                raise RuntimeError("An offline system backup lost its slot")
            program.symlink_to("/usr/bin/echo")
            if shutil.which("update-desktop-database"):
                self.chrome.command("update-desktop-database", str(applications))
            offline = system_router.rename(system_router.with_suffix(".offline"))
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "backup openclaw://dashboard":
                    raise RuntimeError("A fresh image displaced a backup found only in the system index")
            offline.rename(system_router)
            links.expect_handler(system_router.name)
            program.unlink()
            cache.unlink(missing_ok=True)
            system_cache.unlink()
            # A database rebuild sorts the new launcher before a later
            # user backup, even if startup initially appended it.
            user_backup = backup.rename(applications / "zz-backup.desktop")
            cache.write_text(f"[MIME Cache]\n{mime}={user_backup.name};\n")
            links.restart_for_registration(inner)
            program.symlink_to("/usr/bin/echo")
            if shutil.which("update-desktop-database"):
                self.chrome.command("update-desktop-database", str(applications))
            offline = system_router.rename(system_router.with_suffix(".offline"))
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "backup openclaw://dashboard":
                    raise RuntimeError("A new AppImage displaced an indexed user backup")
            offline.rename(system_router)
            user_backup.rename(backup)
            backup.write_text(backup_entry)
            cache.unlink()
            program.unlink()
            # Without an index only generic xdg-utils scan the bare
            # desktop files. Keep their working backup reachable too.
            links.restart_for_registration(inner)
            offline = system_router.rename(system_router.with_suffix(".offline"))
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "backup openclaw://dashboard":
                raise RuntimeError("A new AppImage displaced an unindexed system backup")
            offline.rename(system_router)
            if generated.exists() or cache.exists() or preferences.read_bytes() != primary:
                raise RuntimeError("AppImage startup changed the unindexed system route")
            # GIO now omits the backup. The on-disk declaration is
            # enough for generic XDG once the program returns.
            backup.write_text(backup_entry.replace("/usr/bin/echo", str(program)))
            links.restart_for_registration(inner)
            program.symlink_to("/usr/bin/echo")
            offline = system_router.rename(system_router.with_suffix(".offline"))
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "backup openclaw://dashboard":
                raise RuntimeError("A fresh image displaced a returning unindexed backup")
            offline.rename(system_router)
            if generated.exists() or cache.exists() or preferences.read_bytes() != primary:
                raise RuntimeError("Startup changed the returning backup's discovery order")
            backup.write_text(backup_entry)
            program.unlink()
            system_cache.write_text(f"[MIME Cache]\n{mime}={backup.name};{system_router.name};\n")
            saved_prefix = os.environ.get("XDG_MENU_PREFIX")
            # An interrupted withdrawal leaves the old index slot. It
            # must not count as a live association ahead of the backup.
            generated.write_bytes(withdrawn)
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
            links.restart_for_registration(inner)
            if generated.read_bytes() != withdrawn or generated.name in cache.read_text():
                raise RuntimeError("A stale cache slot revived a withdrawn association")
            generated.unlink()
            cache.unlink()
            for prefix in ("", "xfce-", "kde-"):
                # Only the menu preference identifies this unavailable
                # backup at startup. GIO needs its slot once it returns.
                os.environ["XDG_MENU_PREFIX"] = "" if prefix == "kde-" else prefix
                defaults = alternate / f"{prefix}defaults.list"
                defaults.write_text(f"[Default Applications]\n{mime}={backup.name};\n")
                hidden = backup.rename(backup.with_suffix(".offline"))
                links.restart_for_registration(inner)
                hidden.rename(backup)
                os.environ["XDG_MENU_PREFIX"] = prefix
                offline = system_router.rename(system_router.with_suffix(".offline"))
                for opener in (("xdg-open",), ("gio", "open")):
                    if self.chrome.command(*opener, "openclaw://dashboard") != "backup openclaw://dashboard":
                        raise RuntimeError("A fresh image displaced the system backup during a router outage")
                offline.rename(system_router)
                defaults.unlink()
            preferences.unlink()
            # A menu default still belongs to the user while its
            # application is offline, even when it leads the system cache.
            os.environ["XDG_MENU_PREFIX"] = "kde-"
            menu = alternate / "kde-defaults.list"
            menu.write_text(f"[Default Applications]\n{mime}={backup.name};\n")
            system_cache.write_text(f"[MIME Cache]\n{mime}={backup.name};\n")
            offline = backup.rename(backup.with_suffix(".offline"))
            links.restart_for_registration(inner)
            offline.rename(backup)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "backup openclaw://dashboard":
                raise RuntimeError("A user cache masked the returning menu default")
            if generated.exists() or cache.exists():
                raise RuntimeError("A menu choice became a stale cache hit")
            menu.unlink()
            if saved_prefix is None:
                del os.environ["XDG_MENU_PREFIX"]
            else:
                os.environ["XDG_MENU_PREFIX"] = saved_prefix
            system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
            backup.unlink()
            # XFCE sees a saved router. Other desktops reach the same
            # system router only by skipping a missing user command.
            desktop = preferences.with_name("xfce-mimeapps.list")
            saved_router = f"[Default Applications]\n{mime}={router.name};\n".encode()
            desktop.write_bytes(saved_router)
            cache.write_bytes(shared)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            del os.environ["XDG_CURRENT_DESKTOP"]
            if desktop.read_bytes() != saved_router or cache.read_bytes() != shared:
                raise RuntimeError("A desktop-specific selection changed the shared index")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("Starting the portable image in XFCE displaced another desktop's router")
            # Even a live first slot can move behind a new candidate when
            # the desktop rebuilds its user index in filename order.
            system_router.rename(router)
            system_cache.unlink()
            cache.write_text(f"[MIME Cache]\n{mime}={router.name};\n")
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            del os.environ["XDG_CURRENT_DESKTOP"]
            if shutil.which("update-desktop-database"):
                self.chrome.command("update-desktop-database", str(applications))
            if generated.exists() or self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A database rebuild displaced a router outside XFCE")
            cache.unlink()
            user_default = desktop.rename(applications / "defaults.list")
            indented = saved_router.replace(mime.encode(), f"  {mime}".encode())
            user_default.write_bytes(indented)
            direct = router.read_text()
            router.write_text(direct.replace("/usr/bin/echo", '"/usr/bin/echo"'))
            links.restart_for_registration(inner)
            links.expect_handler(router.name)
            if user_default.read_bytes() != indented or generated.name not in self.chrome.command("gio", "mime", mime):
                raise RuntimeError("A saved user defaults.list prevented candidate discovery")
            router.write_text(direct)
            user_default.unlink()
            generated.unlink()
            preferences.write_bytes(saved_router)
            cache.write_text(f"[MIME Cache]\n{mime}={router.name};\n")
            desktop.write_bytes(saved_router)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            links.expect_handler(router.name)
            del os.environ["XDG_CURRENT_DESKTOP"]
            if desktop.read_bytes() != saved_router or not generated.exists():
                raise RuntimeError("Matching router choices prevented AppImage discovery")
            desktop.unlink()
            links.expect_handler(router.name)
            if preferences.read_bytes() != saved_router or generated.name not in self.chrome.command("gio", "mime", mime):
                raise RuntimeError("The portable image is not available beside the saved router")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("The portable image displaced the saved router")
            listed = cache.read_bytes()
            backup.write_text(backup_entry)
            system_cache.write_text(f"[MIME Cache]\n{mime}={backup.name};\n")
            generated.unlink()
            links.restart_for_registration(inner)
            links.expect_handler(router.name)
            if not generated.exists() or cache.read_bytes() != listed or preferences.read_bytes() != saved_router:
                raise RuntimeError("The surviving cache slot did not restore the portable candidate in place")
            generated.write_text(legacy_entry.replace(str(previous), str(outer)))
            links.restart_for_registration(inner)
            links.expect_handler(router.name)
            if "X-OpenClaw-Exec=" not in generated.read_text() or cache.read_bytes() != listed:
                raise RuntimeError("The running legacy candidate was not adopted in place")
            # Installing a system backup must not strand the existing
            # user cache slot at its old path when the image moves.
            listed = f"[MIME Cache]\n{mime}={generated.name};\n".encode()
            cache.write_bytes(listed)
            menu.write_text(f"[Default Applications]\n{mime}={backup.name};\n")
            outer = outer.rename(outer.with_name("Moved.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_handler(router.name)
            if cache.read_bytes() != listed or preferences.read_bytes() != saved_router:
                raise RuntimeError("Moving the portable candidate changed the saved route or cache order")
            offline = router.rename(router.with_suffix(".offline"))
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("Moving the existing candidate stranded its cache slot")
            offline.rename(router)
            menu.unlink()
            # A further named backup must not block repair of the
            # user's earlier, already indexed choice.
            ordered = f"[Default Applications]\n{mime}={router.name};{generated.name};{backup.name};\n".encode()
            preferences.write_bytes(ordered)
            outer = outer.rename(outer.with_name("Updated.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_handler(router.name)
            if cache.read_bytes() != listed or preferences.read_bytes() != ordered:
                raise RuntimeError("Repairing a named fallback changed the saved order")
            offline = router.rename(router.with_suffix(".offline"))
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("A later backup prevented delivery to the moved image")
            offline.rename(router)
            # GIO opens a quoted router, but generic XDG reaches the
            # image. Repair the command without changing either route.
            router.write_text(direct.replace("/usr/bin/echo", '"/usr/bin/echo"'))
            generated.write_text(legacy_entry.replace(str(previous), str(outer)))
            links.restart_for_registration(inner)
            adopted = generated.read_text()
            if "X-OpenClaw-Exec=" not in adopted or f"MimeType={mime}" not in adopted.splitlines():
                raise RuntimeError("Adopting the named fallback changed its cacheless visibility")
            outer = outer.rename(outer.with_name("Secondary.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The XDG fallback still points to the old AppImage")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("Moving the XDG fallback displaced the GIO router")
            if cache.read_bytes() != listed or preferences.read_bytes() != ordered:
                raise RuntimeError("Moving the XDG fallback changed handler preferences")
            router.write_text(direct)
            backup.unlink()
            system_cache.unlink()
            self.chrome.command("xdg-mime", "default", generated.name, mime)
            links.expect_current_handler(outer, declaration=mime)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("Selecting the portable image did not deliver the link")
            # XFCE can select a route that is already shared. A move
            # should leave that route available in other sessions.
            preferences.unlink()
            desktop.write_bytes(single_default)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            outer = outer.rename(outer.with_name("Shared.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer, declaration=mime)
            del os.environ["XDG_CURRENT_DESKTOP"]
            if cache.read_bytes() != listed or self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("Moving the XFCE selection removed the existing shared route")
            links.expect_handler(generated.name)
            # The middle slot matters when a router goes offline after
            # the move. GIO must still reach this image before the tail.
            alternate_router.write_text(direct.replace("echo router", "echo alternate"))
            middle = (
                f"[MIME Cache]\n{mime}={router.name};{generated.name};{alternate_router.name};\n"
                "text/plain=editor.desktop;\n"
            ).encode()
            cache.write_bytes(middle)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            outer = outer.rename(outer.with_name("Middle.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer, declaration=mime)
            del os.environ["XDG_CURRENT_DESKTOP"]
            if cache.read_bytes() != middle or preferences.exists() or desktop.read_bytes() != single_default:
                raise RuntimeError("Moving the middle XFCE handler changed shared discovery")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("Moving the middle handler displaced the primary")
            offline = router.rename(router.with_suffix(".offline"))
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("GIO skipped the moved image during an outage")
            offline.rename(router)
            alternate_router.unlink()
            cache.write_bytes(listed)
            generated.unlink()
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_current_handler(outer)
            if cache.read_bytes() != listed or desktop.read_bytes() != single_default:
                raise RuntimeError("Recreating the only shared launcher changed its existing route")
            # The package can lose its association at the same time as a
            # separately selected image moves. Both must settle in one launch.
            local_package.write_bytes(link_package)
            package_removal = f"[Removed Associations]\n{mime}={launcher.name};\n".encode()
            preferences.write_bytes(single_default + package_removal)
            saved = {path: path.read_bytes() for path in (local_package, preferences, desktop)}
            cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};\n")
            outer = outer.rename(outer.with_name("Selected.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer)
            if cache.read_bytes() != listed or any(path.read_bytes() != data for path, data in saved.items()):
                raise RuntimeError("Package removal changed saved choices or left a stale package slot")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("Package removal stranded the selected AppImage until another restart")
            # GIO can launch an image with spaces. Generic XDG still
            # needs a runnable first cache slot after package removal.
            for contents, order, filename in (
                (link_package, (generated, router), "First Copy.AppImage"),
                (package_bytes, (router, generated), "Second Copy.AppImage"),
            ):
                local_package.write_bytes(contents)
                cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{order[0].name};{order[1].name};\n")
                outer = outer.rename(outer.with_name(filename))
                os.environ["APPIMAGE"] = str(outer)
                links.restart_for_registration(inner)
                links.expect_current_handler(outer)
                if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("The quoted AppImage lost the saved selection")
                if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("The quoted AppImage blocked the remaining router")
                if cache.read_text() != f"[MIME Cache]\n{mime}={router.name};{generated.name};\n":
                    raise RuntimeError("The package withdrawal lost a fallback")
            router.rename(system_router)
            for prefix in ("", "xfce-"):
                os.environ["XDG_MENU_PREFIX"] = prefix
                index = system_cache.with_name(prefix + system_cache.name)
                index.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
                cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};\n")
                outer = outer.rename(outer.with_name(f"{prefix}Third Copy.AppImage"))
                os.environ["APPIMAGE"] = str(outer)
                links.restart_for_registration(inner)
                links.expect_current_handler(outer)
                if mime in cache.read_text() or self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("A quoted user slot masked the system router")
                # Without the saved default, GIO needs the image's slot.
                # XDG must still follow the lower index in its own menu.
                preferences.write_bytes(package_removal)
                extra = ""
                if prefix:
                    # Only generic XDG appends the URL to a bare command.
                    # Both generic choices work, but GIO needs the image.
                    direct = system_router.read_text()
                    system_router.write_text(direct.replace("router %u", "router"))
                    bare.write_text(direct.replace("router %u", "local"))
                    extra = f"{bare.name};"
                cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};{extra}\n")
                links.restart_for_registration(inner)
                links.expect_current_handler(outer)
                if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("The lower index stranded the only GIO command")
                if system_router.name in cache.read_text() or self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("The menu router moved or stopped receiving links")
                if prefix:
                    if bare.name not in cache.read_text():
                        raise RuntimeError("The split route discarded the local fallback")
                    bare.unlink()
                    system_router.write_text(direct)
                preferences.write_bytes(single_default + package_removal)
                index.unlink()
            if saved_prefix is None:
                del os.environ["XDG_MENU_PREFIX"]
            else:
                os.environ["XDG_MENU_PREFIX"] = saved_prefix
            system_router.rename(router)
            # No explicit selection. Repair the recorded command but
            # keep a working generic route when the package slot goes.
            preferences.write_bytes(package_removal)
            package_first = f"[MIME Cache]\n{mime}={launcher.name};{generated.name};{router.name};\n"
            cache.write_text(package_first)
            outer = outer.rename(outer.with_name("Implicit Copy.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            if f'Exec="{outer}" %u' not in generated.read_text().splitlines() or preferences.read_bytes() != package_removal:
                raise RuntimeError("Command repair changed the opt-out or missed the moved image")
            links.expect_handler(router.name)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("The repaired command hid the only generic route")
            # A desktop reindex can put the package back before a
            # restart of the same image or a different distribution.
            unchanged = generated.read_bytes()
            for executable in (inner, binary):
                cache.write_text(package_first)
                if executable == binary:
                    del os.environ["APPIMAGE"], os.environ["APPDIR"]
                links.restart_for_registration(executable)
                os.environ.update(APPIMAGE=str(outer), APPDIR=str(mount))
                if generated.read_bytes() != unchanged or preferences.read_bytes() != package_removal:
                    raise RuntimeError("Cleanup changed the quoted launcher or the opt-out")
                if cache.read_text() != f"[MIME Cache]\n{mime}={router.name};{generated.name};\n":
                    raise RuntimeError("An unchanged quoted command displaced the router")
                if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("The unchanged command blocked generic URL delivery")
            # XDG follows the index even for a removed association.
            alternate_router.write_text(direct.replace("echo router", "echo withdrawn"))
            preferences.write_text(f"[Removed Associations]\n{mime}={launcher.name};{alternate_router.name};\n")
            cache.write_text(package_first.replace(router.name, f"{alternate_router.name};{router.name}"))
            links.restart_for_registration(inner)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("Package cleanup sent a link to an opted-out router")
            alternate_router.unlink()
            # GIO still selects the added image. Generic XDG cannot use
            # its quoted path in the former bare package's first slot.
            added = package_removal + f"[Added Associations]\n{mime}={generated.name};\n".encode()
            preferences.write_bytes(added)
            local_package.write_bytes(package_bytes)
            cache.write_text(package_first)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer)
            if preferences.read_bytes() != added or local_package.read_bytes() != package_bytes:
                raise RuntimeError("Reordering the cache changed the package or saved associations")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The added image lost its URL")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("The bare package slot took precedence over the router")
            preferences.write_bytes(package_removal)
            local_package.write_bytes(link_package)
            generated.write_text(legacy_entry.replace(str(previous), str(outer)))
            tauri = generated.read_bytes()
            cache.write_text(package_first)
            del os.environ["APPIMAGE"], os.environ["APPDIR"]
            links.restart_for_registration()
            os.environ.update(APPIMAGE=str(outer), APPDIR=str(mount))
            if generated.read_bytes() != tauri:
                raise RuntimeError("Package withdrawal rewrote the legacy AppImage")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("A quoted legacy image stranded its fallback")
            generated.write_bytes(unchanged)
            # A system route may work only in generic XDG. Preserve GIO's
            # working image even when XDG skips the missing TryExec check.
            router.rename(system_router)
            system_router.write_text(direct.replace("Exec=", "TryExec=/offline/missing\nExec="))
            system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
            for xfce, filename in ((False, outer.name), (True, outer.name), (False, "New Copy.AppImage")):
                cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};\n")
                if outer.name != filename:
                    outer = outer.rename(outer.with_name(filename))
                    os.environ["APPIMAGE"] = str(outer)
                    if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
                        raise RuntimeError("GIO still found a handler before the command repair")
                if xfce:
                    os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
                links.restart_for_registration(inner)
                if xfce:
                    links.expect_current_handler(outer)
                    del os.environ["XDG_CURRENT_DESKTOP"]
                # An XFCE default does not replace discovery in a second session.
                links.expect_current_handler(outer)
                if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("The generic system route displaced the selected GIO image")
                if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                    raise RuntimeError("The system router with a missing TryExec lost the generic URL")
            # XFCE can select a different app altogether. GIO still needs
            # the advertised image in sessions without that preference.
            alternate_router.write_text(direct.replace("echo router", "echo xfce"))
            desktop.write_text(f"[Default Applications]\n{mime}={alternate_router.name};\n")
            cache.write_text(f"[MIME Cache]\n{mime}={launcher.name};{generated.name};\n")
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "xfce openclaw://dashboard":
                raise RuntimeError("The XFCE router lost the link")
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_current_handler(outer)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("An XFCE router erased the shared GIO handler")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("An XFCE router displaced the generic handler")
            desktop.write_bytes(single_default)
            alternate_router.unlink()
            system_router.rename(router)
            router.write_text(direct)
            system_cache.unlink()
            cache.write_bytes(listed)
            local_package.unlink()
            self.record("restart retires the package and delivers the URL to the moved selection")
            # A working quoted router can serve GIO during a move while
            # generic XDG still needs the existing shared command.
            preferences.write_bytes(saved_router)
            router.write_text(direct.replace("/usr/bin/echo", '"/usr/bin/echo"'))
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            outer = outer.rename(outer.with_name("Restored.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer)
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_handler(router.name)
            if cache.read_bytes() != listed or self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The shared GIO fallback masked the working XDG choice")
            router.write_text(direct)
            desktop.unlink()
            # A shared default can name a handler whose association
            # was separately removed in a lower preference file.
            preferences.write_bytes(single_default)
            withdrawal_file = applications / "mimeapps.list"
            withdrawal_file.write_bytes(removed)
            outer = outer.rename(outer.with_name("Explicit.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer, declaration="")
            if generated.name in cache.read_text() or withdrawal_file.read_bytes() != removed:
                raise RuntimeError("Repairing a named choice re-enabled its association")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The saved selection still used the old command")
            withdrawal_file.unlink()
            cache.write_bytes(listed)
            # Generic xdg-utils skip Tauri's quoted command and use the
            # lower saved router. GIO still honors the user's first choice.
            lower = alternate / "mimeapps.list"
            lower.write_bytes(saved_router)
            generated.write_text(legacy_entry.replace(str(previous), str(outer)))
            links.restart_for_registration(inner)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("In-place adoption changed the lower XDG route")
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("In-place adoption lost the GIO selection")
            # A quoted lower router still serves GIO during the move.
            # Generic XDG now relies on the existing user slot.
            router.write_text(direct.replace("/usr/bin/echo", '"/usr/bin/echo"'))
            outer = outer.rename(outer.with_name("Renamed.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer)
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("XDG still resolves the old AppImage path")
            if preferences.read_bytes() != single_default or lower.read_bytes() != saved_router:
                raise RuntimeError("Moving a selected AppImage changed saved preferences")
            # After clearing a removal, XFCE can select a legacy launcher
            # whose shared declaration is still withdrawn.
            router.write_text(direct)
            preferences.unlink()
            cache.unlink(missing_ok=True)
            desktop.write_bytes(single_default)
            private = legacy_entry.replace(str(previous), str(outer)).replace(
                f"MimeType={mime}\n", f"MimeType=\nX-OpenClaw-Removed={mime}\n"
            )
            generated.write_text(private)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration(inner)
            if not set(private.splitlines()).issubset(generated.read_text().splitlines()):
                raise RuntimeError("Adoption changed the withdrawn launcher's command or types")
            # During a move the lower defaults can disagree. The XFCE
            # selection still owns the command, never the shared index.
            backup.write_text(backup_entry.replace("/usr/bin/echo", '"/usr/bin/echo"'))
            shared_choice = f"[Default Applications]\n{mime}={backup.name};\n".encode()
            preferences.write_bytes(shared_choice)
            outer = outer.rename(outer.with_name("Relocated.AppImage"))
            os.environ["APPIMAGE"] = str(outer)
            links.restart_for_registration(inner)
            links.expect_current_handler(outer, declaration="")
            del os.environ["XDG_CURRENT_DESKTOP"]
            if desktop.read_bytes() != single_default or lower.read_bytes() != saved_router or cache.exists():
                raise RuntimeError("An XFCE-only move changed shared routing")
            shared_delivery = self.chrome.command("gio", "open", "openclaw://dashboard")
            if preferences.read_bytes() != shared_choice or shared_delivery != "backup openclaw://dashboard":
                raise RuntimeError("An XFCE-only move displaced the shared GIO choice")
            if self.chrome.command("xdg-open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("An XFCE-only move displaced the lower XDG router")
            preferences.unlink()
            backup.unlink()
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "router openclaw://dashboard":
                raise RuntimeError("The desktop-only AppImage replaced the shared router")
            desktop.unlink()
            lower.unlink()
        finally:
            del os.environ["APPIMAGE"], os.environ["APPDIR"]
        inner.unlink()
        outer.unlink()
        self.record("a standalone image preserves offline wrappers and stays selectable beside a saved router")

        # Removing just the launcher file leaves XDG trying an ID that
        # GIO skips. The working router still owns the second slot.
        router.write_text(f"[Desktop Entry]\nType=Application\nName=Router\nExec=/usr/bin/echo %u\nMimeType={mime};\n")
        preferences.write_bytes(removed)
        portable = previous.with_name("Travel Copy.AppImage")
        shutil.copy2("/usr/bin/true", portable)
        for legacy_command in (f'"{binary}" %u', f'"{binary}" --profile mine %u', f'"{portable}" %u', None):
            if legacy_command:
                generated.write_text(legacy_entry.replace(f'"{previous}" %u', legacy_command))
            else:
                generated.unlink()
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};{router.name};\n")
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("Expected a cached opt-out before startup")
            links.restart_for_registration()
            if preferences.read_bytes() != removed or generated.exists() != bool(legacy_command):
                raise RuntimeError("Startup recreated a deleted handler or changed the removal")
            if f"{mime}={router.name};" not in cache.read_text().splitlines():
                raise RuntimeError("An opted-out handler still blocks the router")
            if legacy_command:
                if f"Exec={legacy_command}" not in generated.read_text().splitlines():
                    raise RuntimeError("Opting out changed the legacy command")
                if shutil.which("update-desktop-database"):
                    self.chrome.command("update-desktop-database", str(applications))
            if self.chrome.command("xdg-mime", "query", "default", mime) != router.name:
                raise RuntimeError("Discovery resurrected the opted-out launcher")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("The remaining router did not receive the full URL")
        portable.unlink()
        self.record("restart preserves opt-outs across a legacy reindex and launcher deletion")
        preferences.unlink()
        # Once both OpenClaw entries are gone, XDG can still stop at a
        # deleted ID instead of the working router GIO already selected.
        unrelated = applications / "unrelated"
        unrelated.mkdir(mode=0o100)
        surviving = f"{router.name};\ntext/plain=editor.desktop;\n"
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;{surviving}")
        try:
            links.expect_handler(router.name)
            if self.chrome.command("xdg-mime", "query", "default", mime) != "deleted.desktop":
                raise RuntimeError("Expected XDG to stop at the deleted ID")
            links.restart_for_registration()
            expected = f"[MIME Cache]\n{mime}={surviving}"
            if preferences.exists() or generated.exists() or cache.read_text() != expected:
                raise RuntimeError("Removing a stale prefix changed a surviving association")
            for opener in (("xdg-open",), ("gio", "open")):
                if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                    raise RuntimeError("A search-only directory left the shared router unreachable")
        finally:
            unrelated.rmdir()
        cache.write_text(f"[MIME Cache]\n{mime}={generated.name};{router.name};\n")
        links.expect_handler(router.name)
        if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
            raise RuntimeError("XDG did not report the missing first launcher")
        links.restart_for_registration()
        links.expect_current_handler()
        if preferences.exists() or f"{mime}={generated.name};{router.name};" not in cache.read_text().splitlines():
            raise RuntimeError("Recovering a deleted launcher changed fallback order or wrote a preference")
        self.record("restart recovers a deleted first launcher beside a working fallback")

        # XDG can report a deleted ID while GIO skips the next missing
        # command too. Repair should preserve the surviving routers' order.
        alternate_router.write_bytes(router.read_bytes())
        generated.write_text(old_entry)
        cache.write_text(
            f"[MIME Cache]\n{mime}=deleted.desktop;gone.desktop;{generated.name};"
            f"removed.desktop;{router.name};{alternate_router.name};\n"
        )
        links.expect_handler(router.name)
        if self.chrome.command("xdg-mime", "query", "default", mime) != "deleted.desktop":
            raise RuntimeError("Expected a stale XDG entry ahead of the missing launcher")
        # A search-only directory can answer a specific filename lookup.
        # Its existence alone cannot reserve every deleted launcher.
        unrelated = applications / "unrelated"
        unrelated.mkdir(mode=0o100)
        try:
            links.restart_for_registration()
        finally:
            unrelated.rmdir()
        links.expect_current_handler()
        if preferences.exists() or self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
            raise RuntimeError("Repair lost the original cache order or wrote a default")
        surviving = f"{router.name};{alternate_router.name};"
        if f"{mime}={generated.name};{surviving}" not in cache.read_text().splitlines():
            raise RuntimeError("Recovery kept a deleted leader or reordered the surviving routers")
        self.record("restart restores the earlier launcher behind a deleted cache entry")
        preferences.write_bytes(removed)
        links.restart_for_registration()
        links.expect_handler(router.name)
        if preferences.read_bytes() != removed or f"{mime}={surviving}" not in cache.read_text().splitlines():
            raise RuntimeError("Opting out after recovery lost the working route")
        for opener in (("xdg-open",), ("gio", "open")):
            if self.chrome.command(*opener, "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The surviving router did not receive the full URL after recovery")
        preferences.unlink()
        # A directory rebuild would discard the recovered system-only
        # backup on the other scheme. Keep both its slot and saved list.
        generated.write_text(old_entry)
        test_type = "x-scheme-handler/openclaw-aot"
        saved_test = f"[Default Applications]\n{test_type}={generated.name};system-backup.desktop;\n".encode()
        test_row = f"{test_type}=system-backup.desktop;openclaw-desktop-aot-test-handler.desktop;"
        preferences.write_bytes(saved_test)
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;{generated.name};\n{test_row}\n")
        if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
            raise RuntimeError("An unindexed router unexpectedly handled the URL")
        links.restart_for_registration()
        links.expect_current_handler()
        if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
            raise RuntimeError("The moved app did not reclaim its slot")
        if preferences.read_bytes() != saved_test or test_row not in cache.read_text().splitlines():
            raise RuntimeError("Ordinary registration changed the test profile's saved backup")
        # A local declaration can be missing from the stale row because
        # the user removed the app from this scheme.
        withdrawn_router = applications / "withdrawn.desktop"
        withdrawn_router.write_bytes(router.read_bytes())
        preferences.write_bytes(saved_test + f"[Removed Associations]\n{mime}={withdrawn_router.name};\n".encode())
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;{generated.name};\n{test_row}\n")
        links.restart_for_registration()
        if withdrawn_router.name in cache.read_text() or router.name not in cache.read_text():
            raise RuntimeError("Stale row repair ignored a local fallback removal")
        withdrawn_router.unlink()
        preferences.write_bytes(saved_test)
        # A surviving offline slot must not hide a second, unindexed
        # launcher just because its executable is away during recovery.
        generated.write_text(old_entry)
        alternate_router.write_text(router.read_text().replace("/usr/bin/echo", "/offline/router"))
        returning = applications / "returning.desktop"
        returning.write_text(router.read_text().replace("/usr/bin/echo", "/offline/app"))
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;{alternate_router.name};\n{test_row}\n")
        if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
            raise RuntimeError("GIO unexpectedly resolved the offline fallback before repair")
        links.restart_for_registration()
        links.expect_current_handler()
        row = f"{mime}={generated.name};{alternate_router.name};{returning.name};{router.name};"
        if row not in cache.read_text().splitlines() or test_row not in cache.read_text().splitlines():
            raise RuntimeError("Recovery lost an offline local fallback or reordered a surviving ID")
        returning.unlink()
        alternate_router.write_bytes(router.read_bytes())
        generated.write_text(old_entry)
        if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
            raise RuntimeError("An offline launcher hid the local GIO fallback after recovery")
        preferences.unlink()
        self.record("restart repairs the ordinary command and preserves the test profile backup")
        # XFCE selects the app, but the shared cache lists only the router.
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        desktop = preferences.with_name("xfce-mimeapps.list")
        desktop.write_bytes(single_default)
        generated.write_text(old_entry)
        cache.write_text(f"[MIME Cache]\n{mime}=deleted.desktop;{router.name};\n")
        links.expect_handler(router.name)
        links.restart_for_registration()
        links.expect_current_handler(declaration="")
        del os.environ["XDG_CURRENT_DESKTOP"]
        links.expect_handler(router.name)
        if preferences.exists() or desktop.read_bytes() != single_default:
            raise RuntimeError("Restoring an XFCE command changed a saved preference")
        self.record("restart repairs an XFCE selection without changing the shared fallback")
        # A saved XFCE choice must not change discovery on another desktop.
        os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
        shared = f"[MIME Cache]\n{mime}={router.name};{alternate_router.name};\n".encode()
        cache.write_bytes(shared)
        links.expect_current_handler(declaration="")
        links.restart_for_registration()
        links.expect_current_handler(declaration="")
        del os.environ["XDG_CURRENT_DESKTOP"]
        links.expect_handler(router.name)
        if cache.read_bytes() != shared:
            raise RuntimeError("Resolving a desktop default changed the shared router index")
        alternate_router.unlink()

        # An entry anywhere in the user index would outrank this system router.
        os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
        system_router = launcher.with_name("system-router.desktop")
        system_router.write_bytes(router.read_bytes())
        system_cache = launcher.with_name("mimeinfo.cache")
        original = system_cache.read_bytes()
        system_cache.write_text(f"[MIME Cache]\n{mime}={system_router.name};\n")
        cache.unlink()
        for state in ("live", "moved", "withdrawn", "removed"):
            if state in ("moved", "removed"):
                generated.write_text(old_entry)
            if state == "removed":
                preferences.write_bytes(removed)
            if state == "withdrawn":
                # Withdrawal can be interrupted after the entry was
                # saved but before the old cache slot was cleared.
                generated.write_text(old_entry.replace(f"MimeType={mime};", f"MimeType=\nX-OpenClaw-Removed={mime}"))
                cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
            links.expect_handler(system_router.name)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration()
            links.expect_current_handler(declaration="")
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_handler(system_router.name)
            if self.chrome.command("gio", "open", "openclaw://dashboard") != "openclaw://dashboard":
                raise RuntimeError("The system router did not receive the link after XFCE startup")
            if state == "withdrawn":
                if cache.read_text().splitlines() != ["[MIME Cache]"]:
                    raise RuntimeError("Reopening a withdrawn desktop entry left a stale cache slot")
                cache.unlink()
            if state == "removed":
                if preferences.read_bytes() != removed:
                    raise RuntimeError("Repairing a desktop command cleared a shared removal")
                preferences.unlink()
            if cache.exists() or preferences.exists() or desktop.read_bytes() != single_default:
                raise RuntimeError("Resolving an XFCE default changed shared discovery")
        # A generic backup selected independently in XFCE needs its
        # existing slot on older xdg-utils, even on the first repair.
        primary = applications / "missing.desktop"
        for case in ("offline", "online", "lower", "legacy"):
            if case == "online":
                primary.write_bytes(system_router.read_bytes())
            saved = fallback
            if case in ("lower", "legacy"):
                saved = f"[Default Applications]\n{mime}=earlier.desktop;\n".encode()
                lower = applications / "mimeapps.list" if case == "lower" else launcher.with_name("defaults.list")
                lower.write_bytes(fallback)
            preferences.write_bytes(saved)
            generated.write_text(old_entry)
            cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\n")
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration()
            links.expect_current_handler()
            del os.environ["XDG_CURRENT_DESKTOP"]
            if case == "online":
                links.expect_handler(primary.name)
                primary.unlink()
            links.expect_current_handler()
            if self.chrome.command("xdg-mime", "query", "default", mime) != generated.name:
                raise RuntimeError("XFCE startup removed the shared backup")
            if desktop.read_bytes() != single_default or preferences.read_bytes() != saved:
                raise RuntimeError("The shared backup changed a saved selection")
            if case in ("lower", "legacy"):
                if lower.read_bytes() != fallback:
                    raise RuntimeError("Desktop startup changed the lower preference")
                lower.unlink()
            cache.unlink()
            preferences.unlink()
        for status in ("empty", "stale", "removed", "lower"):
            stale = status != "empty"
            generated.unlink()
            if status == "lower":
                desktop.rename(applications / desktop.name)
            if status in ("removed", "lower"):
                preferences.write_bytes(removed)
            if stale:
                cache.write_text(f"[MIME Cache]\n{mime}={generated.name};\ntext/plain=editor.desktop;\n")
            links.expect_handler(system_router.name)
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            links.restart_for_registration()
            links.expect_handler(generated.name)
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_handler(system_router.name)
            if f"X-OpenClaw-Removed={mime}" not in generated.read_text().splitlines() or cache.exists() != stale:
                raise RuntimeError("Recreating an XFCE launcher advertised it to other desktops")
            if stale:
                if cache.read_text().splitlines() != ["[MIME Cache]", "text/plain=editor.desktop;"]:
                    raise RuntimeError("Recreating the XFCE launcher changed unrelated associations")
                cache.unlink()
            if status == "lower":
                (applications / desktop.name).rename(desktop)
            if status in ("removed", "lower"):
                if preferences.read_bytes() != removed or desktop.read_bytes() != single_default:
                    raise RuntimeError("Recreating the XFCE launcher changed a saved preference")
                preferences.unlink()
        system_router.unlink()
        system_cache.write_bytes(original)
        os.environ["XDG_DATA_DIRS"] = system_data
        self.record("restart leaves user and system routers available outside XFCE")

        # A stale XDG lookup can hide an offline router. A lower XFCE
        # default can also mask the router with a legacy system package.
        lower = launcher.with_name("xfce-mimeapps.list")
        returning = installed / "xfce-router"
        router.write_text(f"[Desktop Entry]\nType=Application\nName=Router\nExec={returning.name} %u\nMimeType={mime};\n")
        for disconnected in (True, False):
            os.environ["XDG_CURRENT_DESKTOP"] = "XFCE"
            generated.write_text(old_entry)
            if disconnected:
                inactive = f"[MIME Cache]\n{mime}=deleted.desktop;{router.name};{generated.name};\n".encode()
                cache.write_bytes(inactive)
                if not self.chrome.command("gio", "mime", mime).startswith("No default applications"):
                    raise RuntimeError("An offline handler still resolved")
            else:
                os.environ["XDG_DATA_DIRS"] = f"{installed}:{system_data}"
                lower.write_bytes(generic)
                cache.write_text(f"[MIME Cache]\n{mime}={router.name};\n")
                links.expect_handler(launcher.name)
            links.restart_for_registration()
            if disconnected:
                links.expect_current_handler()
                if cache.read_bytes() != inactive:
                    raise RuntimeError("Repair reordered an offline router and its existing fallback")
                returning.symlink_to("/usr/bin/echo")
            else:
                links.expect_current_handler(declaration="")
                if lower.read_bytes() != generic:
                    raise RuntimeError("Repair changed the lower XFCE preference")
            del os.environ["XDG_CURRENT_DESKTOP"]
            links.expect_handler(router.name)
            if desktop.read_bytes() != single_default or preferences.exists():
                raise RuntimeError("Repair changed the selected XFCE handler")
        returning.unlink()
        lower.unlink()
        desktop.unlink()
        router.unlink()
        self.record("restart preserves a shared router hidden by an outage or a lower desktop default")

        self.passed = True
        print("PASS: native desktop link registration", flush=True)


class OnboardingHandler(SwitchHandler):
    def do_GET(self):
        parsed = urlsplit(self.path)
        if not self.headers.get("Upgrade") and parsed.path == "/fixture/setup":
            unavailable = "unavailable" in parse_qs(parsed.query)
            self.server.setup_requests.append({"method": "openclaw.setup.auto", "unavailable": unavailable})
            payload = {
                "status": "unavailable" if unavailable else "configured",
                "alternatives": [], "attempts": [], "installedPlugins": [],
            }
            if not unavailable:
                payload["selected"] = {
                    "kind": "fixture", "label": "Synthetic provider",
                    "detail": "Local fixture data", "modelRef": "fixture/model",
                }
            self.reply(200, json.dumps(payload).encode(), "application/json")
        elif not self.headers.get("Upgrade") and parsed.path.startswith("/fixture/assets/"):
            asset = (self.server.card_assets / parsed.path.removeprefix("/fixture/")).resolve()
            if not asset.is_relative_to(self.server.card_assets) or not asset.is_file():
                self.reply(404)
                return
            self.reply(200, asset.read_bytes(), mimetypes.guess_type(asset.name)[0] or "application/octet-stream")
        elif not self.headers.get("Upgrade") and parsed.path in (
            "/fixture/", "/fixture/custodian", "/fixture/settings/model-setup",
            "/fixture/settings/device/permissions", "/fixture/chat/custodian",
        ):
            self.server.document_requests.append({"path": parsed.path, "query": parse_qs(parsed.query)})
            self.server.loads["primary"] += 1
            self.reply(200, (self.server.card_assets / "onboarding-card.html").read_bytes(), "text/html; charset=utf-8")
        else:
            super().do_GET()


class GatewayOnboardingFixture(GatewaySwitchFixture):
    def __init__(self, artifacts_dir, *, install_error=None):
        super().__init__(artifacts_dir)
        self.RequestHandlerClass = OnboardingHandler
        self.document_requests = []
        self.setup_requests = []
        self.card_assets = (Path(__file__).parent / "fixtures/dist").resolve()
        self.binary_sha256 = None
        self.install_error = install_error

    def start(self):
        if not self.install_error and not (self.card_assets / "onboarding-card.html").is_file():
            raise RuntimeError("Build the native setup-card fixture with vite.onboarding.config.ts before this proof")
        super().start()
        # The app must enter its real missing-CLI installation flow.
        (Path.home() / ".openclaw/bin/openclaw").rename(Path.home() / "fixture-cli.py")
        (Path.home() / ".openclaw/openclaw.json").unlink()
        self.config_hash = None
        if self.install_error:
            Path("fixture-install-failure").write_text(self.install_error)

    def stage_binary(self, binary):
        # Tauri's documented Cargo resource layout is target/<profile> with
        # .cargo-lock. Carry the resources compiled into the app, as packaging does.
        directory = Path.home() / "target/debug"
        directory.mkdir(parents=True)
        (directory / ".cargo-lock").touch()
        staged = directory / binary.name
        shutil.copy2(binary, staged)
        self.binary_sha256 = hashlib.sha256(binary.read_bytes()).hexdigest()
        if hashlib.sha256(staged.read_bytes()).hexdigest() != self.binary_sha256:
            raise RuntimeError("Staging changed the native application binary")
        shutil.copytree(binary.parent / "desktop-runtime", directory / "desktop-runtime")
        return staged

    def capture(self, name):
        if self.artifacts_dir:
            time.sleep(1)
            self.chrome.command("import", "-window", "root", str(self.artifacts_dir / f"gateway-onboarding-{name}.png"))

    def exercise(self, app, _binary, wait, Atspi, _restart):
        def click(label, *, prefix=False, role=("button", "push button", "toggle button")):
            node = wait(label, role, prefix=prefix)
            component = node.get_component_iface()
            component.scroll_to(Atspi.ScrollType.ANYWHERE)
            bounds = component.get_extents(Atspi.CoordType.SCREEN)
            self.chrome.command("xdotool", "mousemove", str(bounds.x + bounds.width // 2),
                                str(bounds.y + bounds.height // 2), "click", "1")

        if self.install_error:
            def expect_install_error():
                node = wait("Bundled runtime activation failed:", prefix=True)
                text = Atspi.Text.get_text(node.get_text_iface(), 0, -1)
                if self.install_error not in text:
                    raise RuntimeError(f"Missing installation failure detail: {text!r}")

            wait("Where should your assistant live?", "heading")
            expect_install_error()
            self.capture("fallback")
            click("On another computer", prefix=True)
            wait("Gateway URL", "entry")
            click("On this computer", prefix=True)
            click("Install bundled OpenClaw")
            wait("OpenClaw needs attention", "heading")
            expect_install_error()
            wait("Bundled with app v", prefix=True)
            wait("Installs this app's bundled OpenClaw runtime in ~/.openclaw. Update the desktop app to change versions.")
            attempts = Path("fixture-runtime-install-attempts").read_text().splitlines()
            if len(attempts) != 2:
                raise RuntimeError(f"Expected automatic and manual installation attempts: {attempts!r}")
            self.chrome.record("automatic startup failure offers visible manual Gateway choices and retry", True)
            self.capture("failed-retry")
            self.passed = True
            print("PASS: automatic startup falls back with its error and manual installation remains retryable", flush=True)
            return

        wait("Custodian chat", "heading")
        wait("Using Synthetic provider (fixture/model) on This computer", "heading")
        self.chrome.until(lambda: any(r.get("capabilityAtBoot") and r.get("currentGateway") == {
            "name": "This computer", "kind": "local",
        } for r in self.reports.values()), "shell setup capability installed before the real card boots")
        installed = json.loads(Path("fixture-runtime-installed.json").read_text())
        if not installed["entry"].endswith("/package/node_modules/openclaw/openclaw.mjs"):
            raise RuntimeError("The native installer did not select the staged CLI")
        if not self.document_requests or self.document_requests[0] != {
            "path": "/fixture/custodian", "query": {"onboarding": ["1"]},
        }:
            raise RuntimeError(f"Native onboarding did not preserve the canonical base: {self.document_requests!r}")
        self.config_hash = self.primary_hash()
        main = self.chrome.until(lambda: next(iter(self.windows(app)), None), "onboarding window")
        self.chrome.record("fresh launch installs locally and opens custodian without setup input", True)
        self.capture("automatic-first-run")
        click("Review permissions")
        wait("Native permissions", "heading")
        if self.document_requests[-1]["path"] != "/fixture/settings/device/permissions":
            raise RuntimeError("Native permissions left the selected Gateway base path")
        self.capture("card-permissions")
        click("Open chat", role="link")
        wait("Custodian chat", "heading")
        click("Show unavailable provider", role="link")
        wait("Couldn’t connect your AI", "heading")
        self.capture("card-unavailable")
        click("Open AI setup")
        wait("Local model setup", "heading")
        if self.document_requests[-1]["path"] != "/fixture/settings/model-setup":
            raise RuntimeError("Native AI setup left the selected Gateway base path")
        self.chrome.record("landed setup card opens permissions and AI setup on the selected Gateway", True)
        click("Open chat", role="link")
        wait("Custodian chat", "heading")
        wait("Using Synthetic provider (fixture/model) on This computer", "heading")
        click("Maximize window")
        self.chrome.until(lambda: "_NET_WM_STATE_MAXIMIZED_HORZ" in self.chrome.state(main),
                          "native maximize after onboarding leaves model setup")
        click("Restore window")
        self.chrome.until(lambda: "_NET_WM_STATE_MAXIMIZED_HORZ" not in self.chrome.state(main), "native restore")
        self.chrome.record("window controls survive onboarding to chat under the canonical base", True)
        click("Use a different Gateway")
        wait("Manage Gateways", "heading")
        manager = self.chrome.until(lambda: next((w for w in self.windows(app) if w != main), None), "Gateway manager")
        self.chrome.close_window(manager)
        self.chrome.record("landed setup card opens Gateway management after leaving model setup", True)
        self.capture("chat-controls")
        before_reload = len(self.document_requests)
        click("Reload chat")
        self.chrome.until(lambda: len(self.document_requests) > before_reload and
                          self.document_requests[-1]["path"] == "/fixture/chat/custodian", "chat document reload")
        wait("Using Synthetic provider (fixture/model) on This computer", "heading")
        click("Use a different Gateway")
        wait("Manage Gateways", "heading")
        manager = self.chrome.until(lambda: next((w for w in self.windows(app) if w != main), None), "manager after reload")
        self.chrome.close_window(manager)
        click("Open sibling path")
        wait("Sibling path", "heading")
        click("Use a different Gateway")
        wait("Desktop setup action failed:", prefix=True)
        click("Maximize window")
        wait("Window action failed:", prefix=True)
        if len(self.windows(app)) != 1 or "_NET_WM_STATE_MAXIMIZED_HORZ" in self.chrome.state(main):
            raise RuntimeError("A sibling path controlled the native window or opened Gateway management")
        self.chrome.record("retained card actions are denied outside the canonical base", True)
        self.capture("sibling-denied")
        if self.primary_hash() != self.config_hash:
            raise RuntimeError("Dashboard navigation changed the installed Primary config")
        self.passed = True
        print("PASS: native local onboarding preserves base-path authority for chat and rejects siblings", flush=True)

    def close(self):
        super().close()
        if self.artifacts_dir:
            result = self.artifacts_dir / "gateway-switch-results.json"
            data = json.loads(result.read_text())
            data.update(binarySha256=self.binary_sha256, documentRequests=self.document_requests,
                        setupRequests=self.setup_requests, syntheticInstaller=True, productionSetupCard=True)
            result.unlink()
            (self.artifacts_dir / "gateway-onboarding-results.json").write_text(json.dumps(data, indent=2) + "\n")
