import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCrabboxWorkerDesktopSetup } from "./crabbox-worker-desktop-setup.js";

const browserClosures: Promise<unknown>[] = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanupDirectories) => {
  afterEach(async () => {
    try {
      await Promise.all(browserClosures.splice(0));
    } finally {
      cleanupDirectories();
    }
  });
});
const sessionBus = "unix:path=/run/fixture/bus";
const wallpaper = fs.readFileSync(
  new URL("../assets/openclaw-worker-wallpaper.png", import.meta.url),
);
const setupScript = (wallpaperBase64 = wallpaper.toString("base64")) =>
  createCrabboxWorkerDesktopSetup("cbx_desktop_test", wallpaperBase64, "linux");
const browserLauncherProof = String.raw`
import ctypes, os, pathlib, shlex, shutil, signal, subprocess, sys

root = pathlib.Path(sys.argv[2])
home = root / "home"
bin = root / "bin"
home.mkdir()
bin.mkdir()
flock = shutil.which("flock")
assert flock, "Linux flock is required"
# Adopt the launcher's background child so this fixture can terminate and reap it.
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0
readiness, ready_writer = os.pipe()
environment = {"PATH": str(bin) + ":" + os.environ["PATH"], "HOME": str(home), "FIXTURE_ROOT": str(root), "FIXTURE_READY_FD": str(ready_writer)}
commands = {
    "getent": 'import os; print("fixture:x:0:0::" + os.environ["FIXTURE_ROOT"] + "/home:/bin/bash")',
    "curl": 'import os, pathlib, sys; assert sys.argv[-1] == "http://127.0.0.1:9222/json/version"; sys.exit(0 if (pathlib.Path(os.environ["FIXTURE_ROOT"]) / "ready").exists() else 1)',
    "crabbox-browser": '''import os, pathlib, time
root = pathlib.Path(os.environ["FIXTURE_ROOT"])
with (root / "launches").open("a") as output: output.write("launch" + chr(10))
(root / "browser.pid.tmp").write_text(str(os.getpid()))
(root / "browser.pid.tmp").replace(root / "browser.pid")
with os.fdopen(int(os.environ["FIXTURE_READY_FD"]), "w") as ready: ready.write(str(os.getpid()) + chr(10))
while not (root / "stop").exists(): time.sleep(0.01)
''',
}
for name, body in commands.items():
    target = bin / name
    target.write_text("#!" + sys.executable + "\n" + body + "\n")
    target.chmod(0o700)
(root / "desktop.env").write_text("CRABBOX_DESKTOP_ENV=xfce\nDISPLAY=:99\n")
script = pathlib.Path(sys.argv[1]).read_text()
script = script.replace("/var/lib/crabbox/desktop.env", shlex.quote(str(root / "desktop.env")))
script = script.replace("/usr/local/bin/crabbox-browser", shlex.quote(str(bin / "crabbox-browser")))
launcher = root / "launcher"
launcher.write_text(script)
def interrupted(signum, frame): raise SystemExit(128 + signum)
signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)
first = subprocess.Popen(["/bin/bash", str(launcher)], env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(ready_writer,))
os.close(ready_writer)
try:
    with os.fdopen(readiness) as ready:
        identity = ready.readline()
    assert identity, "Browser fixture did not start"
    browser = int(identity)
    assert int((root / "browser.pid").read_text()) == browser
    locks = list(home.glob(".cache/openclaw/worker-browser/*/.openclaw-launch.lock"))
    assert len(locks) == 1
    def lock_available():
        return subprocess.run([flock, "-n", str(locks[0]), "true"], timeout=5).returncode == 0
    assert not lock_available(), "Launcher released its lock before readiness"
    (root / "ready").touch()
    _, errors = first.communicate()
    assert first.returncode == 0, errors.decode()
    os.kill(browser, 0)
    assert lock_available(), "Browser child kept the launch lock after readiness"
    second = subprocess.run(["/bin/bash", str(launcher)], env=environment, capture_output=True, timeout=5)
    assert second.returncode == 0, second.stderr.decode()
    os.kill(browser, 0)
    assert int((root / "browser.pid").read_text()) == browser
    assert len((root / "launches").read_text().splitlines()) == 1
finally:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    (root / "stop").touch()
    if first.poll() is None: first.terminate()
    first.communicate()
    while True:
        try: os.waitpid(-1, 0)
        except ChildProcessError: break
`;
type RendererState =
  | "healthy"
  | "wrong-bus"
  | "wrong-display"
  | "missing"
  | "multiple"
  | "disappeared";
type ReloadState = "healthy" | "missing" | "replaced" | "wrong-bus";

function desktopFixture(
  renderer: RendererState,
  {
    reload = "healthy",
    launch = true,
    installedWallpaper = "same",
    wallpaperBase64,
  }: {
    reload?: ReloadState;
    launch?: boolean;
    installedWallpaper?: "same" | "changed" | "missing";
    wallpaperBase64?: string;
  } = {},
) {
  const root = tempDirs.make("crabbox-desktop-setup-");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const proc = path.join(root, "proc");
  for (const directory of [home, bin]) {
    fs.mkdirSync(directory);
  }
  const wallpaperPath = path.join(home, ".local/share/backgrounds/openclaw-worker.png");
  if (installedWallpaper !== "missing") {
    fs.mkdirSync(path.dirname(wallpaperPath), { recursive: true });
    fs.writeFileSync(
      wallpaperPath,
      installedWallpaper === "same" ? wallpaper : "previous wallpaper",
    );
  }
  fs.writeFileSync(path.join(root, "desktop.env"), "CRABBOX_DESKTOP_ENV=xfce\nDISPLAY=:99\n");
  fs.writeFileSync(path.join(root, "events"), "");
  const processEnvironment = (pid: number, display = ":99", bus = sessionBus) => {
    const directory = path.join(proc, String(pid));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "environ"),
      `DISPLAY=${display}\0DBUS_SESSION_BUS_ADDRESS=${bus}\0XDG_RUNTIME_DIR=/run/fixture\0`,
    );
  };
  processEnvironment(100);
  if (renderer !== "missing" && renderer !== "disappeared") {
    processEnvironment(
      101,
      renderer === "wrong-display" ? ":0" : ":99",
      renderer === "wrong-bus" ? "unix:path=/run/other/bus" : sessionBus,
    );
  }
  if (renderer === "multiple") {
    processEnvironment(102);
  }
  const renderers = path.join(root, "renderers");
  fs.writeFileSync(
    renderers,
    renderer === "missing" ? "" : renderer === "multiple" ? "101\n102\n" : "101\n",
  );
  const commands: Record<string, string> = {
    getent: 'printf "fixture:x:%s:%s::%s:/bin/bash\\n" "$(id -u)" "$(id -g)" "$FIXTURE_ROOT/home"',
    sudo: 'shift 2; exec "$@"',
    install: `args=()
while [ "$#" -gt 0 ]; do
  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
done
/usr/bin/install "\${args[@]}"`,
    pgrep: `[ "$1 $2 $3" = "-u $(id -u) -x" ]
case "$4" in
  xfce4-session) echo 100 ;;
  xfdesktop) [ -s "$FIXTURE_ROOT/renderers" ]; cat "$FIXTURE_ROOT/renderers" ;;
  *) exit 1 ;;
esac`,
    pkill: `[ "$2 $3 $4 $5" = "-u $(id -u) -x xfdesktop" ]
printf 'kill:%s\\n' "$1" >>"$FIXTURE_ROOT/events"
: >"$FIXTURE_ROOT/renderers"`,
    nohup: `echo launch >>"$FIXTURE_ROOT/events"
exec "$@"`,
    sleep: `echo settle >>"$FIXTURE_ROOT/events"
if [ "$FIXTURE_LAUNCH" = true ]; then /bin/sleep "$@"; fi`,
    "xfconf-query": `if [ "$3" = "-l" ]; then
  echo /backdrop/screen0/monitor0/workspace0/last-image
else
  printf 'setting:%s\\n' "$4" >>"$FIXTURE_ROOT/events"
fi`,
    xrandr: "printf 'Monitors: 1\\n 0: +screen 1024/270x768/203+0+0 screen\\n'",
    xfdesktop: `if [ "\${1-}" = "--reload" ]; then
  echo reload >>"$FIXTURE_ROOT/events"
  case "$FIXTURE_RELOAD" in
    healthy) exit 0 ;;
    missing) : >"$FIXTURE_ROOT/renderers"; exit 0 ;;
  esac
  pid=201
else
  [ "$FIXTURE_LAUNCH" = true ] || exit 1
  pid=200
fi
bus="$DBUS_SESSION_BUS_ADDRESS"
[ "$FIXTURE_RELOAD" != wrong-bus ] || bus=unix:path=/run/other/bus
mkdir -p "$FIXTURE_ROOT/proc/$pid"
printf 'DISPLAY=%s\\0DBUS_SESSION_BUS_ADDRESS=%s\\0' "$DISPLAY" "$bus" >"$FIXTURE_ROOT/proc/$pid/environ"
printf '%s\\n' "$pid" >"$FIXTURE_ROOT/renderers"`,
  };
  for (const [command, body] of Object.entries(commands)) {
    fs.writeFileSync(path.join(bin, command), `#!/bin/bash\nset -euo pipefail\n${body}\n`, {
      mode: 0o700,
    });
  }
  const systemCommands = "awk base64 cat cmp curl cut flock grep id mkdir mktemp rm sed seq sort";
  for (const command of systemCommands.split(" ")) {
    fs.symlinkSync(`/usr/bin/${command}`, path.join(bin, command));
  }
  const script = setupScript(wallpaperBase64)
    .replaceAll("/var/lib/crabbox/desktop.env", path.join(root, "desktop.env"))
    .replaceAll("/proc/$process_pid/environ", `${proc}/$process_pid/environ`)
    .replaceAll("/usr/local/bin/", `${bin}/`);
  const scriptPath = path.join(root, "setup.sh");
  fs.writeFileSync(scriptPath, script);
  const result = spawnSync("/bin/bash", [scriptPath], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      PATH: bin,
      HOME: home,
      FIXTURE_ROOT: root,
      FIXTURE_RELOAD: reload,
      FIXTURE_LAUNCH: String(launch),
      DISPLAY: ":0",
      DBUS_SESSION_BUS_ADDRESS: "wrong-login-session",
    },
  });
  expect(result.error).toBeUndefined();
  return {
    result,
    wallpaperPath,
    renderers: fs.readFileSync(renderers, "utf8").trim(),
    events: fs.readFileSync(path.join(root, "events"), "utf8").trim().split("\n").filter(Boolean),
  };
}

function expectRestart({ result, renderers, events }: ReturnType<typeof desktopFixture>) {
  expect(result.status, result.stderr).toBe(0);
  expect(renderers).toBe("200");
  expect(events.slice(0, 2)).toEqual(["kill:-TERM", "kill:-KILL"]);
  expect(events.filter((event) => event === "launch")).toHaveLength(1);
}

function expectRetainedRenderer(events: string[]) {
  expect(events.filter((event) => /^(kill:|launch$|settle$)/u.test(event))).toEqual([]);
  expect(events.at(-1)).toBe("reload");
}

describe.skipIf(process.platform === "win32")("generated browser readiness wait", () => {
  it.each([
    { target: "linux", readyMs: 1_250, probeMs: 2_000 },
    { target: "linux", readyMs: 1_250, probeMs: 1_000 },
    { target: "macos", readyMs: 21_250, probeMs: 12_000 },
  ] as const)("bounds slow probes and sleeps on $target", ({ target, readyMs, probeMs }) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "plugin.crabbox.desktop-browser-ready": readyMs,
        "plugin.crabbox.desktop-browser-cdp-probe": probeMs,
      }),
    );
    try {
      const setup = createCrabboxWorkerDesktopSetup("cbx_fixture", "Zg==", target, "fixture");
      const start = setup.indexOf("cdp_url=");
      const end = setup.indexOf(
        target === "linux" ? "\nWORKER_BROWSER_LAUNCHER_EOF" : "\nCRABBOX_BROWSER_LOCKED",
        start,
      );
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const script = setup
        .slice(start, end)
        .replaceAll("/proc/uptime", '"$root/uptime"')
        .replaceAll("/usr/bin/perl", "clock_ms")
        .replaceAll("/usr/bin/curl", "curl")
        .replaceAll("/usr/bin/nohup", "nohup");
      const root = tempDirs.make("crabbox-readiness-clock-");
      const result = spawnSync("/bin/bash", [], {
        cwd: root,
        encoding: "utf8",
        input: [
          "set -eu",
          'root="$PWD"; profile="$root"; browser=fixture; CRABBOX_BROWSER_PROFILE="$root"',
          'now=0; echo 0 >"$root/clock"; echo "0.000 0" >"$root/uptime"',
          'clock_ms() { cat "$root/clock"; }',
          'advance() { now=$(($(cat "$root/clock") + $1)); echo "$now" >"$root/clock"; printf "%d.%03d 0\\n" "$((now / 1000))" "$((now % 1000))" >"$root/uptime"; }',
          'to_ms() { awk -v t="$1" \'BEGIN { printf "%.0f", 1000*t }\'; }',
          'curl() { while [[ $1 != --max-time ]]; do shift; done; shift; if [[ -e probed ]]; then advance "$(to_ms "$1")"; else touch probed; fi; return 1; }',
          'sleep() { advance "$(to_ms "$1")"; }',
          "nohup() { :; }",
          script,
        ].join("\n"),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("did not become ready");
      expect(Number(fs.readFileSync(path.join(root, "clock"), "utf8"))).toBe(readyMs);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.skipIf(process.platform !== "linux")("Crabbox desktop renderer setup", () => {
  it("reuses the live browser after releasing only the completed launcher's lock", async ({
    signal,
  }) => {
    const root = tempDirs.make("crabbox-browser-launch-");
    const launcher = setupScript().match(
      /<<'WORKER_BROWSER_LAUNCHER_EOF'\n([\s\S]*?)\nWORKER_BROWSER_LAUNCHER_EOF/u,
    )?.[1];
    expect(launcher).toBeDefined();
    const launcherFile = path.join(root, "browser.sh");
    fs.writeFileSync(launcherFile, `${launcher}\n`);
    const child = spawn("python3", ["-c", browserLauncherProof, launcherFile, root], {
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const closed = once(child, "close");
    browserClosures.push(closed);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    try {
      const [code] = await withinTest(closed, signal);
      expect(code, stderr).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await closed;
    }
  });

  it("resumes without Python and retains the bound renderer", () => {
    const { result, wallpaperPath, renderers, events } = desktopFixture("healthy");
    expect(result.status, result.stderr).toBe(0);
    expect(renderers).toBe("101");
    expectRetainedRenderer(events);
    expect(events.some((event) => event.endsWith("/last-image"))).toBe(true);
    expect(fs.readFileSync(wallpaperPath).equals(wallpaper)).toBe(true);
  });

  it.each(["changed", "missing"] as const)(
    "restarts a bound renderer when the installed wallpaper is %s",
    (installedWallpaper) => {
      const fixture = desktopFixture("healthy", { installedWallpaper });
      expectRestart(fixture);
      expect(fs.readFileSync(fixture.wallpaperPath).equals(wallpaper)).toBe(true);
      expect(fs.statSync(fixture.wallpaperPath).mode & 0o777).toBe(0o644);
    },
  );

  it("keeps the installed wallpaper and renderer when decoding fails", () => {
    const { result, wallpaperPath, events } = desktopFixture("healthy", {
      wallpaperBase64: "AQID!",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("base64:");
    expect(fs.readFileSync(wallpaperPath).equals(wallpaper)).toBe(true);
    expect(events).toEqual([]);
  });

  it.each<RendererState>(["wrong-bus", "wrong-display", "missing", "multiple", "disappeared"])(
    "re-homes a %s renderer before updating the wallpaper",
    (renderer) => {
      const fixture = desktopFixture(renderer);
      expectRestart(fixture);
      const { events } = fixture;
      expect(events.indexOf("launch")).toBeLessThan(
        events.findIndex((event) => event.startsWith("setting:")),
      );
      expect(events.at(-1)).toBe("reload");
    },
  );

  it("fails before wallpaper publication when a replacement renderer cannot converge", () => {
    const { result, events } = desktopFixture("missing", { launch: false });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("renderer did not converge on the worker session");
    expect(events.some((event) => event.startsWith("setting:"))).toBe(false);
    expect(events).not.toContain("reload");
  });

  it.each<ReloadState>(["missing", "replaced", "wrong-bus"])(
    "rejects a renderer that is %s after reload",
    (reload) => {
      const { result, events } = desktopFixture("healthy", { reload });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        reload === "replaced"
          ? "renderer changed during reload"
          : "renderer lost its worker session during reload",
      );
      expectRetainedRenderer(events);
    },
  );
});
