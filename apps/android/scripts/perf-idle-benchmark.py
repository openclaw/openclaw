#!/usr/bin/env python3
import argparse
import json
import pathlib
import re
import subprocess
import time

parser = argparse.ArgumentParser(
    description="Measure the foreground Android app without changing its screen or animation settings. "
    "Keep the display awake and the measured screen visible; do not interact during sampling."
)
parser.add_argument("--adb", default="adb")
parser.add_argument("--device", required=True)
parser.add_argument("--package", default="ai.openclaw.app.debug")
parser.add_argument("--out", required=True, type=pathlib.Path)
parser.add_argument("--samples", type=int, default=5)
parser.add_argument("--duration", type=float, default=40)
parser.add_argument("--settle", type=float, default=20)
args = parser.parse_args()
if args.samples < 1 or args.duration <= 0 or args.settle < 0:
    parser.error("samples and duration must be positive; settle must not be negative")
args.out.mkdir(parents=True, exist_ok=False)


def adb(*command):
    return subprocess.check_output(
        [args.adb, "-s", args.device, *command], text=True
    ).strip()


def cpu_ticks(pid):
    stat = adb("shell", "run-as", args.package, "cat", f"/proc/{pid}/stat")
    fields = stat[stat.rfind(")") + 2 :].split()
    return int(fields[11]) + int(fields[12])


def require_visible_app():
    if not re.search(r"mWakefulness=Awake\b", adb("shell", "dumpsys", "power")):
        raise RuntimeError("Display is asleep; keep it awake throughout the measurement")
    windows = adb("shell", "dumpsys", "window")
    if not re.search(r"mCurrentFocus=Window\{[^\n]*\s" + re.escape(args.package) + "/", windows):
        raise RuntimeError("App is not in the foreground; keep the measured screen visible")


settings = {
    key: adb("shell", "settings", "get", "global", key)
    for key in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale")
}
(args.out / "settings.json").write_text(json.dumps(settings, indent=2))
ticks_per_second = int(adb("shell", "getconf", "CLK_TCK"))
time.sleep(args.settle)
samples = []
for index in range(args.samples):
    require_visible_app()
    pid = adb("shell", "pidof", args.package)
    if not pid.isdecimal():
        raise RuntimeError("Expected one running app process")
    adb("shell", "dumpsys", "gfxinfo", args.package, "reset")
    ticks_before = cpu_ticks(pid)
    started = time.monotonic()
    time.sleep(args.duration)
    ticks_after = cpu_ticks(pid)
    elapsed = time.monotonic() - started
    if adb("shell", "pidof", args.package) != pid:
        raise RuntimeError("App restarted during the measurement")
    gfx = adb("shell", "dumpsys", "gfxinfo", args.package, "framestats")
    require_visible_app()
    (args.out / f"sample-{index + 1}-gfxinfo.txt").write_text(gfx)
    match = re.search(r"Total frames rendered:\s*(\d+)", gfx)
    if match is None:
        raise RuntimeError("Android did not report a frame count")
    sample = {
        "frames": int(match.group(1)),
        "elapsed_seconds": elapsed,
        "cpu_seconds": (ticks_after - ticks_before) / ticks_per_second,
        "cpu_one_core_percent": 100 * (ticks_after - ticks_before) / ticks_per_second / elapsed,
    }
    samples.append(sample)
    (args.out / "samples.json").write_text(json.dumps(samples, indent=2))
    print(json.dumps(sample), flush=True)
