import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const scriptPath = "scripts/create-dmg.sh";

function makeApp(
  entries: Record<string, string> = {
    CFBundleName: "OpenClaw",
    CFBundleShortVersionString: "2026.6.16",
  },
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "openclaw-create-dmg-"));
  tempDirs.push(dir);
  const app = path.join(dir, "OpenClaw.app");
  const contents = path.join(app, "Contents");
  mkdirSync(contents, { recursive: true });
  const dict = Object.entries(entries)
    .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
    .join("");
  writeFileSync(
    path.join(contents, "Info.plist"),
    `<plist version="1.0"><dict>${dict}</dict></plist>`,
    "utf8",
  );
  return app;
}

function makeFakeDmgTools() {
  const dir = mkdtempSync(path.join(tmpdir(), "openclaw-create-dmg-tools-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "bin");
  const hdiutilLog = path.join(dir, "hdiutil.log");
  const osascriptLog = path.join(dir, "osascript.applescript");
  mkdirSync(bin, { recursive: true });
  const executable = (name: string, script: string) => {
    const file = path.join(bin, name);
    writeFileSync(file, script, "utf8");
    chmodSync(file, 0o755);
  };
  executable(
    "hdiutil",
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$HDIUTIL_LOG"
command_name="\${1:-}"
shift || true
if [[ "\${HDIUTIL_FAIL_ON:-}" == "$command_name" ]]; then
  exit 17
fi
value_after() {
  local key="$1"; shift
  while (($#)); do
    if [[ "$1" == "$key" ]]; then printf '%s' "$2"; return; fi
    shift
  done
}
case "$command_name" in
  create)
    create_attempts_file="\${HDIUTIL_LOG}.create-attempts"
    create_attempts=0
    if [[ -f "$create_attempts_file" ]]; then
      create_attempts="$(cat "$create_attempts_file")"
    fi
    create_attempts=$((create_attempts + 1))
    printf '%s' "$create_attempts" > "$create_attempts_file"
    : > "\${!#}"
    if (( create_attempts <= \${HDIUTIL_CREATE_BUSY_COUNT:-0} )); then
      echo "hdiutil: create failed - Resource busy" >&2
      exit 16
    fi
    ;;
  attach)
    printf '%s' "$1" > "\${HDIUTIL_LOG}.image"
    if [[ "\${HDIUTIL_ATTACH_EAGAIN:-0}" == "1" ]]; then
      echo "hdiutil: attach failed - Resource temporarily unavailable" >&2
      exit 35
    fi
    mountpoint="$(value_after -mountpoint "$@")"
    if [[ "\${HDIUTIL_ATTACH_MARKER:-0}" == "1" && -n "$mountpoint" ]]; then
      mkdir -p "$mountpoint"
      printf mounted > "$mountpoint/live-volume-file"
    fi
    printf '%s' "$mountpoint" > "\${HDIUTIL_LOG}.attached"
    printf '/dev/disk99\tGUID_partition_scheme\t\n/dev/disk99s1\tApple_HFS\t%s\n' "$mountpoint"
    ;;
  detach)
    if [[ "\${HDIUTIL_DETACH_FAIL:-0}" == "1" ]]; then
      exit 9
    fi
    detach_attempts_file="\${HDIUTIL_LOG}.detach-attempts"
    detach_attempts=0
    if [[ -f "$detach_attempts_file" ]]; then
      detach_attempts="$(cat "$detach_attempts_file")"
    fi
    detach_attempts=$((detach_attempts + 1))
    printf '%s' "$detach_attempts" > "$detach_attempts_file"
    vanish_at="\${HDIUTIL_DETACH_VANISH_AT:-0}"
    if (( vanish_at > 0 && detach_attempts >= vanish_at )); then
      rm -f "\${HDIUTIL_LOG}.attached" "\${HDIUTIL_LOG}.image"
      echo "hdiutil: detach failed - No such file or directory" >&2
      exit 1
    fi
    if (( detach_attempts <= \${HDIUTIL_DETACH_FAIL_COUNT:-0} )); then
      exit 9
    fi
    rm -f "\${HDIUTIL_LOG}.attached" "\${HDIUTIL_LOG}.image"
    ;;
  info)
    images=""
    if [[ -f "\${HDIUTIL_LOG}.image" ]]; then
      images="<dict><key>image-path</key><string>$(cat "\${HDIUTIL_LOG}.image")</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk99</string></dict><dict><key>dev-entry</key><string>/dev/disk99s1</string></dict></array></dict>"
    fi
    printf '<plist version="1.0"><dict><key>images</key><array>%s</array></dict></plist>\\n' "$images"
    ;;
  resize)
    if [[ "\${1:-}" == "-limits" ]]; then
      printf '100 200 300\\n'
    fi
    ;;
  convert)
    output="$(value_after -o "$@")"
    [[ -n "$output" ]]
    printf 'converted' > "$output"
    ;;
  verify)
    [[ -f "\${1:-}" ]]
    ;;
esac
`,
  );
  executable(
    "osascript",
    '#!/usr/bin/env bash\nif [[ "$1" == -l ]]; then exec /usr/bin/osascript "$@"; fi\ncat > "$OSASCRIPT_LOG"\nexit 0\n',
  );
  for (const command of ["sleep", "sync"]) {
    executable(command, `#!/bin/bash\nprintf '${command} %s\\n' "$*" >> "$HDIUTIL_LOG"\n`);
  }
  executable(
    "mount",
    `#!/bin/bash
echo '/dev/disk1s1 on / (apfs, sealed, local, read-only, journaled)'
[[ -f "$HDIUTIL_LOG.attached" ]] && echo "/dev/disk99s1 on $(cat "$HDIUTIL_LOG.attached") (hfs, local, nobrowse)"
exit 0
`,
  );
  return {
    env: {
      HDIUTIL_LOG: hdiutilLog,
      OSASCRIPT_LOG: osascriptLog,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SKIP_DMG_STYLE: "1",
    },
    hdiutilLog,
    osascriptLog,
  };
}

function runScript(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync("/bin/bash", [scriptPath, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function fixture(subdirectory = "") {
  const app = makeApp();
  const root = mkdtempSync(path.join(tmpdir(), "openclaw-create-dmg-output-"));
  tempDirs.push(root);
  const outputDir = path.join(root, subdirectory);
  const output = path.join(outputDir, "OpenClaw.dmg");
  const tools = makeFakeDmgTools();
  return {
    outputDir,
    output,
    tools,
    run: (env: NodeJS.ProcessEnv = {}) => runScript([app, output], { ...tools.env, ...env }),
  };
}

function expectPrivateDmgMount(log: string): string {
  const attach = log.match(/^attach (.+)\/image-rw\.dmg -mountpoint (.+) -nobrowse$/m);
  const runRoot = attach?.[1];
  const mountPoint = attach?.[2];
  if (!runRoot || !mountPoint) {
    throw new Error("Expected a DMG attach command with image and mount paths");
  }
  expect(path.relative(tmpdir(), runRoot)).toMatch(/^openclaw-dmg\.[^/]+$/);
  expect(mountPoint).toBe(path.join(runRoot, "mount"));
  const detachTargets = Array.from(
    log.matchAll(/^detach (.+?)(?: -(?:quiet|force))?$/gm),
    ([, target]) => target,
  );
  expect(detachTargets).toContain(mountPoint);
  expect(detachTargets.filter((target) => target !== "/dev/disk99s1")).toEqual(
    detachTargets.filter((target) => target === mountPoint),
  );
  return mountPoint;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("create-dmg plist validation", () => {
  it("keeps resize-limit scratch data private to the run", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script).toContain('DMG_LIMITS_PATH="$DMG_TEMP/resize-limits.txt"');
    expect(script).toContain('hdiutil resize -limits "$DMG_RW_PATH" >"$DMG_LIMITS_PATH"');
    expect(script).not.toContain("/tmp/openclaw-dmg-limits.txt");
  });

  it.runIf(process.platform === "darwin")(
    "fails before hdiutil when required plist keys are missing",
    () => {
      const app = makeApp({ CFBundleName: "OpenClaw" });
      const result = runScript([app, path.join(path.dirname(app), "out.dmg")]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Does Not Exist");
      expect(result.stdout).not.toContain("Creating DMG:");
    },
  );
});

describe.runIf(process.platform === "darwin")("create-dmg ownership boundaries", () => {
  it("resolves a missing mount below a symlink and checks binary hdiutil data before cleanup", () => {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-disk-image-"));
    tempDirs.push(root);
    symlinkSync(".", path.join(root, "alias"), "dir");
    symlinkSync("loop", path.join(root, "loop"), "dir");
    const input = `<plist version="1.0"><dict><key>images</key><array>
      <dict><key>image-path</key><string>loop/unrelated.dmg</string></dict>
      <dict>
      <key>image-path</key><string>alias/./archive.dmg</string>
      <key>metadata</key><data>YWJj</data>
      <key>system-entities</key><array>
        <dict><key>dev-entry</key><string>/dev/disk8s1</string>
          <key>mount-point</key><string>alias/removed/mount</string></dict>
        <dict><key>dev-entry</key><string>/dev/disk8</string></dict>
        <dict><key>dev-entry</key><string>/dev/disk12</string></dict>
      </array></dict></array></dict></plist>`;
    const binary = spawnSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
      input,
    });
    expect(binary.status, binary.stderr.toString()).toBe(0);
    const probe = (plist: Buffer, status = 0) =>
      spawnSync(
        "/bin/bash",
        [
          "-c",
          `source "$1"
hdiutil() { [[ "$*" == "info -plist" ]] || exit 90; cat; return "$HDI_STATUS"; }
disk_image_devices archive.dmg "" removed/mount`,
          "probe",
          path.resolve("scripts/lib/mac-disk-image.sh"),
        ],
        {
          cwd: root,
          encoding: "utf8",
          input: plist,
          env: { PATH: "/usr/bin:/bin", HDI_STATUS: String(status) },
        },
      );
    const result = probe(binary.stdout);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("/dev/disk8\n");
    const failed = probe(binary.stdout, 17);
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("hdiutil info failed with exit code 17");
    const malformed = probe(Buffer.from("not a property list"));
    expect(malformed.status).not.toBe(0);
    expect(malformed.stderr).toContain("invalid hdiutil info");
  });

  it.each(["", "nested/artifacts"])(
    "publishes to %s without touching caller siblings",
    (subdirectory) => {
      const { outputDir, output, tools, run } = fixture(subdirectory);
      const sibling = path.join(outputDir, "OpenClaw-rw.dmg");
      if (!subdirectory) {
        writeFileSync(output, "previous output", "utf8");
        writeFileSync(sibling, "caller owned", "utf8");
      }

      const result = run();

      expect(result.status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("converted");
      if (!subdirectory) {
        expect(readFileSync(sibling, "utf8")).toBe("caller owned");
      }
      const log = readFileSync(tools.hdiutilLog, "utf8");
      expectPrivateDmgMount(log);
      const create = log.split("\n").find((line) => line.startsWith("create "));
      expect(create).toContain("-srcfolder ");
      expect(create).not.toMatch(/\s-(?:size|megabytes|sectors)\s/);
      expect(log).not.toContain(sibling);
    },
  );

  it.each([
    [
      "malformed",
      { DMG_WINDOW_BOUNDS: "400 nope 900 420" },
      "DMG_WINDOW_BOUNDS must contain only integer values",
    ],
    [
      "multiline",
      { DMG_WINDOW_BOUNDS: "400 100 900 420\nnope" },
      "DMG_WINDOW_BOUNDS must be a single line",
    ],
    [
      "invalid resize slack",
      { DMG_EXTRA_SECTORS: "-1" },
      "DMG_EXTRA_SECTORS must be a finite non-negative integer",
    ],
  ] satisfies [string, NodeJS.ProcessEnv, string][])(
    "fails before image creation with %s",
    (_name, env, error) => {
      const { output, tools, run } = fixture();
      const result = run(env);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
      expect(existsSync(output)).toBe(false);
      expect(existsSync(tools.hdiutilLog) ? readFileSync(tools.hdiutilLog, "utf8") : "").toBe("");
    },
  );

  it("preserves an existing output when verification fails", () => {
    const { output, run } = fixture();
    writeFileSync(output, "previous output", "utf8");

    const result = run({ HDIUTIL_FAIL_ON: "verify" });

    expect(result.status).not.toBe(0);
    expect(readFileSync(output, "utf8")).toBe("previous output");
  });

  it.each([
    ["recovers", "2", 0, 3],
    ["stops after the retry budget", "3", 16, 3],
  ] as const)(
    "%s when image creation reports Resource busy",
    (_name, failures, status, attempts) => {
      const { output, tools, run } = fixture();

      const result = run({ HDIUTIL_CREATE_BUSY_COUNT: failures });

      expect(result.status, result.stderr).toBe(status);
      const log = readFileSync(tools.hdiutilLog, "utf8");
      const attachIndex = log.indexOf("attach ");
      const creationLog = attachIndex === -1 ? log : log.slice(0, attachIndex);
      expect(log.match(/^create /gm)).toHaveLength(attempts);
      expect(creationLog.match(/^sleep /gm)).toHaveLength(2);
      expect(result.stderr.match(/^hdiutil: create failed - Resource busy$/gm)).toHaveLength(
        status === 0 ? 2 : 3,
      );
      expect(existsSync(output)).toBe(status === 0);
      if (status !== 0) {
        expect(log).not.toContain("attach ");
      }
    },
  );

  it("fails before resize and conversion when its private mount cannot detach", () => {
    const { tools, run } = fixture();

    const result = run({
      HDIUTIL_ATTACH_MARKER: "1",
      HDIUTIL_DETACH_FAIL: "1",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Failed to detach DMG mount");
    expect(result.stderr).toContain("Preserving DMG temp root");
    const log = readFileSync(tools.hdiutilLog, "utf8");
    const mountPoint = expectPrivateDmgMount(log);
    expect(log).not.toContain("resize");
    expect(log).not.toContain("convert");
    expect(readFileSync(path.join(mountPoint, "live-volume-file"), "utf8")).toBe("mounted");
    rmSync(path.dirname(mountPoint), { recursive: true, force: true });
  });

  it.each([false, true])(
    "detaches an RW image that a failed attach left without a mount (detach fails: %s)",
    (detachFails) => {
      const { output, tools, run } = fixture();

      const result = run({
        HDIUTIL_ATTACH_EAGAIN: "1",
        HDIUTIL_DETACH_FAIL: detachFails ? "1" : "0",
      });

      expect(result.status, result.stderr).toBe(detachFails ? 1 : 35);
      const log = readFileSync(tools.hdiutilLog, "utf8");
      const image = log.match(/^attach (.+) -mountpoint /m)?.[1] ?? "";
      expect(path.basename(image)).toBe("image-rw.dmg");
      const runRoot = path.dirname(image);
      tempDirs.push(runRoot);
      expect(log).toContain("detach -quiet /dev/disk99");
      expect(log).not.toContain("-force");
      expect(existsSync(output)).toBe(false);
      expect(existsSync(image)).toBe(detachFails);
      expect(result.stderr).toContain("hdiutil: attach failed - Resource temporarily unavailable");
      if (detachFails) {
        expect(result.stderr).toContain(
          `ERROR: disk image ${image} is still attached; detach it with: hdiutil detach /dev/disk99\n`,
        );
        expect(result.stderr).toContain(
          `Error: Preserving DMG temp root because its RW image is still attached: ${runRoot}\n`,
        );
      } else {
        expect(result.stderr).not.toContain("Preserving DMG temp root");
      }
    },
  );

  it.each([
    ["vanishes before force", 9, 5, 5],
    ["vanishes during force", 9, 10, 11],
    ["recovers with quiet detach", 6, 0, 7],
    ["recovers with forced detach", 9, 0, 10],
  ] as const)("finalizes an image that %s", (_name, failures, vanishAt, count) => {
    const { output, tools, run } = fixture();
    const result = run({
      HDIUTIL_DETACH_FAIL_COUNT: String(failures),
      HDIUTIL_DETACH_VANISH_AT: String(vanishAt),
    });
    expect(result.status).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("converted");
    expect(result.stderr).not.toContain("Preserving DMG temp root");
    const log = readFileSync(tools.hdiutilLog, "utf8");
    const mountPoint = expectPrivateDmgMount(log);
    const detaches = log.split("\n").filter((line) => line.startsWith("detach "));
    expect(detaches).toHaveLength(count);
    if (vanishAt) {
      expect(existsSync(path.dirname(mountPoint))).toBe(false);
      expect(detaches.filter((line) => line.endsWith("-force"))).toEqual(
        vanishAt === 10 ? ["detach /dev/disk99s1 -force", `detach ${mountPoint} -force`] : [],
      );
    } else {
      expect(detaches.at(-1)).toMatch(failures === 9 ? /-force$/ : /-quiet$/);
      expect(log.indexOf("sync ")).toBeGreaterThan(log.indexOf("attach "));
      expect(log.indexOf("sync ")).toBeLessThan(log.indexOf("sleep "));
      const delays = Array.from(log.matchAll(/^sleep (\d+)$/gm), ([, delay]) => Number(delay));
      expect(delays).toHaveLength(Math.min(failures + 1, 9));
      expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(failures === 9 ? 54 : 35);
    }
  });

  it("styles the private mount without closing unrelated Finder windows", () => {
    const { tools, run } = fixture();

    const result = run({ SKIP_DMG_STYLE: "0" });

    expect(result.status).toBe(0);
    const applescript = readFileSync(tools.osascriptLog, "utf8");
    expect(applescript).toContain('set dmgRoot to POSIX file "');
    expect(applescript).toContain('/mount" as alias');
    expect(applescript).toContain("set dmgDisk to disk of dmgRoot");
    expect(applescript).not.toContain('tell disk "OpenClaw"');
    expect(applescript).not.toContain("close every window");
  });
});
