#!/usr/bin/env python3
"""Exercise the real CI development binary with isolated first-run state.

Run as a non-root user with python3-gi, gir1.2-atspi-2.0, at-spi2-core,
libatk-adaptor, xvfb, xauth and dbus-x11 installed:
  xvfb-run -a dbus-run-session -- python3 apps/linux/tests/first_run.py BINARY

Use the unbundled development build; onboarding scenarios stage its verified
runtime and a synthetic installer without installing a host Gateway service.
--local-start-failure uses a fixture CLI to exercise automatic startup fallback.
--inline-browser uses a synthetic saved Gateway to exercise native child WebViews
and requires xdotool for real pointer input.
--window-chrome checks dragging, resizing, and window controls with xdotool and Openbox.
--gateway-switch checks link registration in its own session, then saved connections,
native windows and the private credential vault.
--gateway-onboarding checks automatic first run and native authority under a Gateway base path.
--quick-chat checks real Quick Chat streaming, disclosure, drafts and agent selection
and requires a private gnome-keyring-daemon.
--desktop-sharing checks the real native settings bridge and an owned synthetic CLI process tree.
"""

import argparse
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time


START_FAILURE = "Fixture: systemd user service is unavailable."


def role_matches(actual_role, expected_role, attributes=None):
    roles = expected_role if isinstance(expected_role, tuple) else (expected_role,)
    # WebKitGTK versions expose the same button as either AT-SPI role name.
    buttons = ("button", "push button")
    if actual_role in roles or (
        actual_role in buttons and any(role in buttons for role in roles)
    ):
        return True
    # Some WebKitGTK builds shift AT-SPI roles but retain HTML semantics.
    attributes = attributes or {}
    tag = attributes.get("tag", "")
    return (
        "heading" in roles
        and attributes.get("computed-role") == "heading"
        and tag in ("h1", "h2", "h3", "h4", "h5", "h6")
        and attributes.get("level") == tag[1:]
    ) or (
        "entry" in roles
        and tag == "input"
        and attributes.get("computed-role") == "textbox"
    )


def exercise(app, Atspi, GLib, *, remote_only, inline_fixture, binary, gateway_switch):
    last_headings = set()
    last_controls = set()

    def text_content(node):
        text = node.get_text_iface()
        if text is None:
            return None
        # Ubuntu 24's GI bindings dispatch text.get_text(...) back through
        # Accessible.get_text(). Calling the interface method is stable on both
        # the Ubuntu 22 and 24 AT-SPI API shapes.
        return Atspi.Text.get_text(text, 0, -1)

    def wait(label, role=None, *, prefix=False, predicate=None):
        deadline = time.monotonic() + 30
        last_error = None
        while time.monotonic() < deadline:
            if app.poll() is not None:
                raise RuntimeError(f"Native app exited with {app.returncode} waiting for {label!r}")
            last_headings.clear()
            last_controls.clear()
            last_error = None
            try:
                desktop = Atspi.get_desktop(0)
                pending = [(desktop, index) for index in reversed(range(desktop.get_child_count()))]
            except GLib.Error as error:
                last_error = error
                pending = []
            # After a restart WebKit can leave an inaccessible process ahead
            # of a live window. Resolve one child at a time so a stale object
            # cannot prevent the rest of this scan from reaching the button.
            visited = 0
            while pending:
                parent, index = pending.pop()
                try:
                    node = parent.get_child_at_index(index)
                    if node is None:
                        continue
                    if parent is desktop:
                        if node.get_process_id() != app.pid:
                            continue
                        visited = 0
                    visited += 1
                    if visited > 500:
                        raise RuntimeError("First-run accessibility tree exceeded 500 nodes")
                    name = node.get_name()
                    # WebKitGTK 2.50.4 emits shifted numeric AT-SPI roles. Ask it
                    # for the role name instead; the child locale is C.UTF-8.
                    actual_role = node.get_localized_role_name()
                    if name and actual_role not in ("application", "frame", "window"):
                        states = node.get_state_set()
                        last_controls.add((
                            actual_role, name[:160],
                            states.contains(Atspi.StateType.VISIBLE),
                            states.contains(Atspi.StateType.SENSITIVE),
                            states.contains(Atspi.StateType.SHOWING),
                        ))
                    if actual_role == "heading":
                        last_headings.add(name)
                    if role is None:
                        content = text_content(node)
                        matches = content is not None and (
                            content.startswith(label) if prefix else content == label
                        )
                    else:
                        named = name.startswith(label) if prefix else name == label
                        matches = named and role_matches(actual_role, role)
                        roles = role if isinstance(role, tuple) else (role,)
                        if named and not matches and any(
                            expected in ("heading", "entry") for expected in roles
                        ):
                            matches = role_matches(actual_role, role, node.get_attributes())
                    # Application-root state queries can block in GTK; only
                    # inspect visibility on the semantic control being asserted.
                    if (
                        matches
                        and node.get_state_set().contains(Atspi.StateType.VISIBLE)
                        and (predicate is None or predicate(node))
                    ):
                        print(f"Observed {label}", flush=True)
                        return node
                    pending.extend((node, child) for child in range(node.get_child_count()))
                except GLib.Error as error:
                    last_error = error
                    if time.monotonic() >= deadline:
                        break
            time.sleep(0.1)
        raise RuntimeError(
            f"Timed out waiting for {label!r}; headings={sorted(last_headings)!r}; "
            f"controls=(role, name, visible, sensitive, showing) {sorted(last_controls)[:80]!r}; "
            f"accessibility error={last_error}"
        )

    def click(label, role="push button", *, prefix=False):
        node = wait(label, role, prefix=prefix)
        action = node.get_action_iface()
        if action is None or action.get_n_actions() == 0 or not action.do_action(0):
            raise RuntimeError(f"Could not activate {label!r} through AT-SPI")

    def empty_entry(label):
        node = wait(label, "entry")
        content = text_content(node)
        if content is None:
            raise RuntimeError(f"Could not read {label!r}; refusing a remote connection")
        if content:
            raise RuntimeError(f"Expected an empty {label!r}; refusing a remote connection")

    if inline_fixture is not None:
        if gateway_switch:
            def restart(*arguments, executable=binary):
                nonlocal app
                app.terminate()
                app.wait(timeout=10)
                with Path("app.log").open("ab") as log:
                    app = subprocess.Popen(
                        [str(executable), *arguments], stdin=subprocess.DEVNULL,
                        stdout=log, stderr=subprocess.STDOUT,
                    )
                inline_fixture.restarted_app = app
                return app

            inline_fixture.exercise(app, binary, wait, Atspi, restart)
        else:
            inline_fixture.exercise(app, binary, wait, Atspi)
        return

    wait("Welcome to OpenClaw", "heading")
    click("Get started")
    wait("Where should your assistant live?", "heading")
    click("On another computer", "toggle button", prefix=True)
    wait("Gateway URL", "toggle button")
    wait("SSH tunnel", "toggle button")
    empty_entry("Gateway URL")
    click("Connect to Gateway")
    wait("Enter a Gateway URL to continue.")
    click("SSH tunnel", "toggle button")
    empty_entry("SSH target")
    wait("Gateway port", "entry")
    click("Connect to Gateway")
    wait("Enter an SSH target to continue.")
    if remote_only:
        print("PASS: native first-run remote choices", flush=True)
        return
    click("Back")
    wait("Welcome to OpenClaw", "heading")
    click("Get started")
    click("On this computer", "toggle button", prefix=True)
    # Stop before installation; the dedicated onboarding fixture owns that proof.
    wait("Install bundled OpenClaw", "push button")
    # The choice owns the visible version; standalone discovery text is hidden here.
    wait("On this computer", "toggle button", prefix=True,
         predicate=lambda node: "Bundled with app v" in node.get_name())
    print("PASS: native first-run remote choices and bundled local installation", flush=True)


def interrupted(signum, _frame):
    raise RuntimeError(f"Native first-run smoke interrupted by signal {signum}")


def drive(binary, *, remote_only, local_start_failure, inline_browser, window_chrome, gateway_switch, gateway_onboarding, quick_chat, desktop_sharing, artifacts_dir, link_registration=False):
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, GLib
    except (ImportError, ValueError) as error:
        raise RuntimeError(f"Install python3-gi and gir1.2-atspi-2.0: {error}") from error

    Atspi.set_timeout(1000, 1000)
    desktop = Atspi.get_desktop(0)
    if desktop is None or desktop.get_child_count():
        raise RuntimeError("AT-SPI needs an empty private accessibility session")

    def capture(outcome):
        if artifacts_dir is None:
            return
        if window_chrome or gateway_switch or gateway_onboarding or local_start_failure or quick_chat or desktop_sharing:
            if outcome == "failed" and inline_fixture is not None:
                inline_fixture.capture("failed")
            return
        if inline_browser:
            scenario = "inline-browser"
        elif local_start_failure:
            scenario = "local-start-failure"
        else:
            scenario = "choices"
        screenshot = artifacts_dir / f"{scenario}-{outcome}.png"
        started = time.monotonic()
        while True:
            subprocess.run(
                ["/usr/bin/import", "-window", "root", str(screenshot)],
                check=True, timeout=10,
            )
            colors = int(subprocess.check_output(
                ["/usr/bin/identify", "-format", "%k", str(screenshot)],
                text=True, timeout=10,
            ))
            elapsed = time.monotonic() - started
            # AT-SPI runs ahead of painting, including a stale first frame.
            # Allow one second to settle; black-root/blank-window frames have two colors.
            if elapsed >= 1 and colors > 2:
                print(f"Screenshot: {screenshot} (captured after {elapsed:.2f}s)", flush=True)
                return
            if elapsed >= 5:
                raise RuntimeError("Native window remained blank while capturing proof")
            time.sleep(0.1)

    inline_fixture = None
    if quick_chat:
        from quick_chat import QuickChatFixture

        inline_fixture = QuickChatFixture(artifacts_dir)
        inline_fixture.start()
    elif inline_browser:
        from inline_browser import GatewayFixture

        inline_fixture = GatewayFixture(artifacts_dir)
        inline_fixture.start()
    elif window_chrome:
        from window_chrome import WindowChromeFixture

        inline_fixture = WindowChromeFixture(artifacts_dir)
        inline_fixture.start()
    elif gateway_switch:
        from gateway_switch import GatewaySwitchFixture, LinkRegistrationFixture

        fixture = LinkRegistrationFixture if link_registration else GatewaySwitchFixture
        inline_fixture = fixture(artifacts_dir)
        inline_fixture.start()
        # Keep GTK resources available without importing the host's desktop
        # entries or MIME preferences into the app or the test's URL openers.
        share = Path.home() / "system-share"
        share.mkdir()
        for name in ("glib-2.0", "icons", "mime", "themes"):
            (share / name).symlink_to(Path("/usr/share") / name)
        os.environ["XDG_DATA_DIRS"] = str(share)
        os.environ["XDG_CONFIG_DIRS"] = str(Path.home() / "system-config")
    elif gateway_onboarding or local_start_failure:
        from gateway_switch import GatewayOnboardingFixture

        inline_fixture = GatewayOnboardingFixture(
            artifacts_dir, install_error=START_FAILURE if local_start_failure else None,
        )
        inline_fixture.start()
        binary = inline_fixture.stage_binary(binary)
    elif desktop_sharing:
        from desktop_sharing import DesktopSharingFixture

        inline_fixture = DesktopSharingFixture(artifacts_dir)
        inline_fixture.start()

    with Path("app.log").open("wb") as log:
        app = subprocess.Popen(
            [str(binary)],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            exercise(
                app, Atspi, GLib,
                remote_only=remote_only,
                inline_fixture=inline_fixture,
                binary=binary,
                gateway_switch=gateway_switch or gateway_onboarding or local_start_failure or desktop_sharing,
            )
        except BaseException:
            try:
                capture("failed")
            except (OSError, subprocess.SubprocessError) as error:
                print(f"Could not capture failed native state: {error}", file=sys.stderr)
            raise
        else:
            capture("passed")
        finally:
            if app.poll() is None:
                app.terminate()
            try:
                app.wait(timeout=5)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait(timeout=5)
            Atspi.exit()
            if inline_fixture is not None:
                inline_fixture.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--driver", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument(
        "--artifacts-dir", type=Path,
        help="Retain a screenshot of the final native state (requires ImageMagick)",
    )
    parser.add_argument("--link-registration", action="store_true", help=argparse.SUPPRESS)
    scenarios = parser.add_mutually_exclusive_group()
    scenarios.add_argument(
        "--remote-only",
        action="store_true",
        help="Stop after validating release-safe remote setup choices",
    )
    scenarios.add_argument(
        "--local-start-failure",
        action="store_true",
        help="Verify automatic startup falls back to manual choices with a visible, retryable error",
    )
    scenarios.add_argument(
        "--inline-browser",
        action="store_true",
        help="Verify real WebKit child input, snapshots, history and dashboard replacement",
    )
    scenarios.add_argument(
        "--window-chrome",
        action="store_true",
        help="Verify real window dragging, resizing, maximize, minimize, and close controls",
    )
    scenarios.add_argument(
        "--gateway-switch", action="store_true",
        help="Verify saved Gateway switching, native windows and credential persistence",
    )
    scenarios.add_argument(
        "--gateway-onboarding", action="store_true",
        help="Verify automatic local onboarding and native controls within the Gateway base path",
    )
    scenarios.add_argument(
        "--quick-chat", action="store_true",
        help="Verify native Quick Chat streaming, disclosure, drafts and agent selection",
    )
    scenarios.add_argument(
        "--desktop-sharing", action="store_true",
        help="Verify native desktop-sharing settings, persistence, selected auth, and child cleanup",
    )
    args = parser.parse_args()
    if sys.platform != "linux" or os.geteuid() == 0:
        parser.error("Run on Linux as a non-root user; do not disable the WebKit sandbox")
    for key in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS"):
        if not os.environ.get(key):
            parser.error("Run inside xvfb-run and a private dbus-run-session")
    binary = args.binary.resolve(strict=True)
    if not os.access(binary, os.X_OK):
        parser.error("The native app binary must be executable")
    if shutil.which("openclaw", path="/usr/bin:/bin"):
        parser.error("The minimal system PATH must not contain an OpenClaw CLI")
    if args.inline_browser and not os.access("/usr/bin/xdotool", os.X_OK):
        parser.error("Inline browser pointer proof requires xdotool")
    if args.window_chrome or args.gateway_switch or args.gateway_onboarding or args.local_start_failure or args.quick_chat or args.desktop_sharing:
        for tool in ("xdotool", "wmctrl", "xprop", "xwininfo", "openbox"):
            if shutil.which(tool) is None:
                parser.error(f"Window chrome proof requires {tool}")
    if (args.gateway_switch or args.gateway_onboarding or args.local_start_failure or args.quick_chat or args.desktop_sharing) and shutil.which("gnome-keyring-daemon") is None:
        parser.error("Native Gateway proof requires a private gnome-keyring-daemon")
    if args.artifacts_dir:
        args.artifacts_dir = args.artifacts_dir.resolve()
        args.artifacts_dir.mkdir(parents=True, exist_ok=True)
        if not all(os.access(f"/usr/bin/{tool}", os.X_OK) for tool in ("import", "identify")):
            parser.error("Screenshot capture requires ImageMagick's import and identify")

    if args.link_registration and not (args.driver and args.gateway_switch):
        parser.error("Link registration is a Gateway switch driver phase")
    if args.driver:
        drive(
            binary,
            remote_only=args.remote_only,
            local_start_failure=args.local_start_failure,
            inline_browser=args.inline_browser,
            window_chrome=args.window_chrome,
            gateway_switch=args.gateway_switch,
            link_registration=args.link_registration,
            gateway_onboarding=args.gateway_onboarding,
            quick_chat=args.quick_chat,
            desktop_sharing=args.desktop_sharing,
            artifacts_dir=args.artifacts_dir,
        )
        return

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, interrupted)
    # The registration matrix restarts the desktop hundreds of times. Give
    # it its own HOME, bus and bounded driver before the storage scenario.
    if args.gateway_switch:
        run_driver(args, binary, link_registration=True)
    run_driver(args, binary)


def run_driver(args, binary, *, link_registration=False):
    with tempfile.TemporaryDirectory(prefix="openclaw-first-run-") as directory:
        root = Path(directory)
        # Allowlisting drops CLI/config overrides, credentials and existing desktop state.
        env = {
            key: os.environ[key]
            for key in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY")
            if key in os.environ
        }
        env.update(
            HOME=str(root),
            PATH="/usr/bin:/bin",
            LANG="C.UTF-8",
            LC_ALL="C.UTF-8",
            GDK_BACKEND="x11",
            XDG_SESSION_TYPE="x11",
            GTK_MODULES="atk-bridge",
            NO_AT_BRIDGE="0",
            PYTHONDONTWRITEBYTECODE="1",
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
        if not any((args.local_start_failure, args.inline_browser, args.gateway_switch, args.gateway_onboarding,
                      args.quick_chat, args.desktop_sharing)):
            # A saved config preserves manual setup, including the window-chrome scenario.
            config = root / ".openclaw/openclaw.json"
            config.parent.mkdir(mode=0o700, parents=True)
            config.write_text("{}\n")
        # Native AT-SPI calls can block Python signal handlers. Keep the deadline
        # and cleanup outside that process, with its app in the same owned group.
        command = [sys.executable, str(Path(__file__).resolve()), "--driver"]
        if args.remote_only:
            command.append("--remote-only")
        if args.local_start_failure:
            command.append("--local-start-failure")
        if args.inline_browser:
            command.append("--inline-browser")
        if args.window_chrome:
            command.append("--window-chrome")
        if args.gateway_switch:
            command.append("--gateway-switch")
        if args.gateway_onboarding:
            command.append("--gateway-onboarding")
        if args.quick_chat:
            command.append("--quick-chat")
        if args.desktop_sharing:
            command.append("--desktop-sharing")
        artifacts = args.artifacts_dir
        if link_registration:
            command = ["dbus-run-session", "--", *command, "--link-registration"]
            if artifacts:
                artifacts = artifacts / "registration"
        if artifacts:
            command.extend(["--artifacts-dir", str(artifacts)])
        command.append(str(binary))
        started = time.monotonic()
        worker = subprocess.Popen(
            command,
            cwd=root,
            env=env,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
        scenario = "Link registration" if link_registration else "Native first-run"
        passed = False
        try:
            try:
                # Desktop sharing observes five complete app lifecycles, including native Quit.
                timeout = 240 if args.desktop_sharing else 120
                code = worker.wait(timeout=timeout)
            except subprocess.TimeoutExpired as error:
                raise RuntimeError(f"{scenario} driver exceeded {timeout} seconds") from error
            if code:
                raise RuntimeError(f"{scenario} driver exited with {code}")
            passed = True
            if args.gateway_switch:
                print(f"{scenario} driver finished in {time.monotonic() - started:.3f}s", flush=True)
        finally:
            try:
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
            finally:
                if not passed and (root / "app.log").is_file():
                    with (root / "app.log").open("rb") as log:
                        log.seek(0, os.SEEK_END)
                        log.seek(max(0, log.tell() - 8000))
                        print("Native app output (isolated environment):", file=sys.stderr)
                        print(log.read().decode(errors="replace"), file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"FAIL: {error}", file=sys.stderr)
        sys.exit(1)
