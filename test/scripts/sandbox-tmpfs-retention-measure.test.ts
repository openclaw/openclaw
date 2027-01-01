import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requirePinnedBun } from "../../scripts/lib/pinned-bun.mts";
import {
  freshTrials,
  persistentTrials,
  summarizeFresh,
  summarizePersistent,
} from "../../scripts/perf/sandbox-measure-samples.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

function cycle(value: number) {
  return {
    stop: { wallMs: value, cliCpuMs: value * 2 },
    restart: { wallMs: value * 3, cliCpuMs: value * 4 },
    warm: { wallMs: value * 5, cliCpuMs: value * 6, guestCpuMs: value * 7 },
  };
}

it("runs the pause controls first and excludes both from fresh results", () => {
  const trials = Array.from(freshTrials(5));
  expect(trials.map(({ label }) => label)).toEqual([
    "AA1",
    "AA2",
    "A1",
    "B1",
    "B2",
    "A2",
    "A3",
    "B3",
    "B4",
    "A4",
    "A5",
    "B5",
  ]);
  const rows = trials.map((trial) => {
    const n = trial.label.startsWith("AA")
      ? 999
      : Number(trial.label.slice(1)) + (trial.arm === "A" ? 0 : 10);
    return Object.assign({ setup: { guestCpuMs: n } }, trial, cycle(n));
  });
  const summary = summarizeFresh(rows);
  expect(summary.A).toMatchObject({
    setup: { guestCpuMs: { median: 3, p95: 5 } },
    stop: { cliCpuMs: { median: 6, p95: 10 } },
  });
  expect(summary.B).toMatchObject({ warm: { guestCpuMs: { median: 91, p95: 105 } } });
});

it("balances the persistent groups and slots without blending the two A0 series", () => {
  const trials = Array.from(persistentTrials(20));
  expect(trials).toHaveLength(80);
  expect(
    trials.slice(0, 8).map(({ pair, group, position, slot }) => [pair, group, position, slot]),
  ).toEqual([
    [1, "AA", 0, "A0"],
    [1, "AA", 1, "A1"],
    [1, "AB", 0, "A0"],
    [1, "AB", 1, "B"],
    [2, "AB", 0, "B"],
    [2, "AB", 1, "A0"],
    [2, "AA", 0, "A1"],
    [2, "AA", 1, "A0"],
  ]);
  const rows = trials.map((trial) => {
    const n = ((trial.pair * 7) % 20) + 1;
    return Object.assign({}, trial, cycle(n + (trial.group === "AB" ? 100 : 0)));
  });
  const summary = summarizePersistent(rows);
  expect(summary.AA).toMatchObject({
    A0: { stop: { wallMs: { median: 10.5, p95: 19 } } },
    A1: { restart: { wallMs: { median: 31.5, p95: 57 } } },
  });
  expect(summary.AB).toMatchObject({
    A0: { stop: { wallMs: { median: 110.5, p95: 119 } } },
    B: { warm: { guestCpuMs: { median: 773.5, p95: 833 } } },
  });
  expect(() => summarizePersistent(rows.filter(({ slot }) => slot !== "B"))).toThrow(
    "Missing measurement group",
  );
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
const script = path.resolve("scripts/perf/sandbox-tmpfs-retention-measure.mjs");
const rootless = process.platform === "linux" && process.getuid?.() !== 0;

function fixture(installFailure = "") {
  const root = dirs.make("tmpfs-retention-");
  const physical = path.join(root, "physical");
  const source = path.join(physical, "source");
  const target = path.join(physical, "target");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, path.join(root, "current"));
  const output = path.join(physical, "output");
  const capture = path.join(root, "capture.json");
  const command = (name: string, body: string) =>
    writeFileSync(path.join(root, name), "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o700 });
  mkdirSync(source);
  mkdirSync(path.join(root, "source"));
  const bytes = Buffer.alloc(512 * 1024 + 17, 13);
  bytes[bytes.length - 1] = 7;
  writeFileSync(path.join(source, "dependency.tgz"), bytes);
  writeFileSync(
    capture,
    JSON.stringify({
      argv: ["create", "--name", "original"],
      extraCreateArgs: [],
      env: { PNPM_CONFIG_STORE_DIR: "/tmp/openclaw-deps" },
    }),
  );
  command("uname", "echo linux");
  command("findmnt", "echo btrfs");
  command(
    "cp",
    `[ "$1 $2 $3" = "-a --reflink=always $ROOT/physical/source" ]
/bin/mkdir -p "$4/node_modules/fixture-dependency"
echo setup > "$4/setup-runs"
echo dependency > "$4/node_modules/fixture-dependency/data-0"
echo modules > "$4/node_modules/.modules.yaml"`,
  );
  command(
    "podman",
    `[ "$1" = --remote=false ]
shift
echo "$*" >> "$ROOT/commands"
case "$1" in
 version|image) echo fixture ;;
 create)
   [ "$2" = --name ]
   case "$3" in *-a0) n=1 ;; *-a1) n=2 ;; *-b) n=3 ;; *) exit 10 ;; esac
   printf '%064d\\n' "$n" ;;
 inspect)
   case "$3" in
    '{{json .Config.Labels}}') echo '{}' ;;
    '{{json .State}}') echo '{"Paused":false,"Status":"running"}' ;;
    *) exit 11 ;;
   esac ;;
 exec)
   case "$3" in
    df)
     echo 'Mounted Size Used'
     echo '/tmp 1073741824 0'
     echo '/var/tmp 268435456 0'
     echo '/tmp/openclaw-deps 4294967296 0'
     echo '/run 268435456 0' ;;
    pnpm) ${installFailure || ":"} ;;
    cp) ;;
    *) exit 12 ;;
   esac ;;
 start|rm) ;;
 stop) echo 'injected stop failure' >&2; exit 13 ;;
 *) exit 14 ;;
esac`,
  );
  const bun = execFileSync(
    requirePinnedBun(),
    ["--no-install", "-e", "process.stdout.write(process.execPath)"],
    { encoding: "utf8", timeout: 15000 },
  );
  const run = (...args: string[]) => {
    const result = spawnSync(
      bun,
      [
        "--no-install",
        script,
        "--root",
        path.join(root, "current") + "/../output",
        "--before",
        capture,
        "--after",
        capture,
        "--image",
        "fixture",
        "--persistent",
        "--source",
        path.join(root, "current") + "/../source",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 15000,
        killSignal: "SIGKILL",
        env: { HOME: root, PATH: root, ROOT: root },
      },
    );
    expect(result.error).toBeUndefined();
    return result;
  };
  return {
    output,
    lexical: path.join(root, "output"),
    run,
    commands: path.join(root, "commands"),
    bytes,
  };
}

describe.runIf(rootless)("rootless tmpfs driver", () => {
  it("refuses insufficient sample counts before changing the root or contacting Podman", () => {
    const { output, commands, run } = fixture();
    const result = run("--pairs", "4");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--pairs must be an integer of at least five");
    expect(existsSync(output)).toBe(false);
    expect(existsSync(commands)).toBe(false);
  });

  it.each(["", "echo 'install warning' >&2"])(
    "reports the bounded install failure from stdout with stderr %j",
    (warning) => {
      const { run, commands, output } = fixture(
        [
          warning,
          "printf '%04096d\\n' 1",
          "echo 'Authorization: Bearer fixture-value'",
          "echo 'token=fixture-value'",
          "echo 'Failed to fetch tarball for js-tokens@4.0.0 from https://example.invalid/private?token=fixture-value in offline mode'",
          "echo 'ERR_PNPM_NO_OFFLINE_META missing-fixture'",
          "exit 1",
        ].join("\n"),
      );
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("ERR_PNPM_NO_OFFLINE_META missing-fixture");
      expect(result.stderr).toContain("js-tokens@4.0.0 from [redacted] in offline mode");
      expect(result.stderr).not.toMatch(/fixture-value|example\.invalid/u);
      expect(result.stderr.length).toBeLessThan(2300);
      if (warning) {
        expect(result.stderr).toContain("install warning");
      }
      expect(readFileSync(commands, "utf8")).toContain("rm -f --time 0 " + "1".padStart(64, "0"));
      expect(existsSync(path.join(output, "summary.json"))).toBe(false);
    },
  );

  it("hashes the final short chunk and removes all three fixtures after a failed stop", () => {
    const { output, lexical, commands, run, bytes } = fixture();
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("injected stop failure");
    expect(existsSync(lexical)).toBe(false);
    expect(result.stderr.trimEnd()).toMatch(
      /\[sandbox-tmpfs-retention-measure\] FAILED \(exit 1\)$/u,
    );
    expect(JSON.parse(readFileSync(path.join(output, "identity.json"), "utf8"))).toMatchObject({
      dependencyArchiveSha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const lines = readFileSync(commands, "utf8").trim().split("\n");
    expect(lines.filter((line) => line.startsWith("rm "))).toEqual(
      [1, 2, 3].map((id) => "rm -f --time 0 " + String(id).padStart(64, "0")),
    );
    expect(existsSync(path.join(output, "samples.jsonl"))).toBe(false);
    expect(existsSync(path.join(output, "summary.json"))).toBe(false);
  });
});
