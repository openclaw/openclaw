import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const SCRIPT = resolve("scripts/openclaw-performance-crabbox.sh");
const CONFIG = ".github/crabbox/openclaw-performance-untrusted.yaml";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const scriptSource = readFileSync(SCRIPT, "utf8");
const definitions = scriptSource.slice(0, scriptSource.lastIndexOf('\ncase "${1:-}" in'));

function shell(code: string, env: NodeJS.ProcessEnv, args: string[] = [], timeout?: number) {
  return spawnSync("/bin/bash", ["-euo", "pipefail", "-c", `${definitions}\n${code}`, ...args], {
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: timeout === undefined ? undefined : 256 * 1024,
  });
}

function readJson(file: string) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJson(file: string, value: unknown) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function linesIfPresent(file: string) {
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function fixture() {
  const root = tempDirs.make("openclaw-performance-crabbox-");
  const artifact = ".artifacts/qa-performance/mock-provider/qa-performance.json";
  const artifactPath = join(root, artifact);
  const payload = join(root, "payload.tar.gz");
  const evidence = join(root, "remote-evidence.json");
  const timing = join(root, "timing.json");
  const output = join(root, ".artifacts/performance-crabbox/evidence/mock-provider.json");
  const contents = Buffer.from('{"status":"ok"}\n');
  mkdirSync(join(root, ".artifacts/qa-performance/mock-provider"), { recursive: true });
  writeFileSync(artifactPath, contents);
  execFileSync("tar", ["-czf", payload, "-C", root, artifact]);
  writeJson(evidence, {
    schemaVersion: 1,
    lane: "mock-provider",
    testedRef: "refs/pull/1/head",
    openclawSha: "a".repeat(40),
    harnessSha: "b".repeat(40),
    workflow: { runAttempt: "1" },
    crabbox: { version: "0.46.0+8ba71f913bbe" },
    command: { finishedAt: "2026-08-21T00:01:00Z" },
    isolation: {
      tailscaleRequested: false,
      tailscaleMetadataAbsent: true,
    },
    artifacts: [{ path: artifact, size: contents.length, sha256: sha256(contents) }],
    lease: { provider: "aws", market: "on-demand", cleanupPolicy: "always" },
  });
  writeJson(timing, {
    provider: "aws",
    leaseId: "cbx_0123456789ab",
    runId: "run_0123456789ab",
    exitCode: 0,
  });
  const expected = join(root, "expected.json");
  writeJson(expected, { ...readJson(evidence), timing: readJson(timing), stopped: true });
  return { artifact, evidence, output, payload, root, timing, expected };
}

function verify(files: ReturnType<typeof fixture>) {
  return spawnSync(
    "bash",
    [
      SCRIPT,
      "verify",
      "mock-provider",
      files.timing,
      "cbx_0123456789ab",
      files.evidence,
      files.payload,
      files.output,
      files.expected,
    ],
    { cwd: files.root, encoding: "utf8" },
  );
}

function prepareSut(
  options: {
    fault?: string;
    family?: number;
    code?: number;
    output?: string;
    runner?: boolean;
  } = {},
) {
  const root = tempDirs.make("performance-imds-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    `#!${process.execPath}
import fs from "node:fs";
const root = ${JSON.stringify(root)}, options = ${JSON.stringify(options)};
const args = process.argv.slice(2);
fs.appendFileSync(root + "/curl-calls", JSON.stringify({args, env:process.env}) + "\\n");
if (args.includes("--version")) {
  console.log("curl fixture\\nProtocols: http https");
  console.log("Features: " + (options.fault === "ipv6" ? "SSL" : "IPv6 SSL"));
  process.exit(0);
}
const family = args.some((arg) => arg.includes("fd00:ec2::254")) ? 6 : 4;
const selected = family === (options.family ?? 6);
const code = selected ? (options.code ?? 7) : 7;
const output = selected ? (options.output ?? "000") : "000";
// Model --fail's nonzero result on reachable HTTP errors in the original probe.
if (args.some((arg) => /^-[^-]*f/.test(arg)) && Number(output) >= 400) process.exit(22);
if (args.includes("--write-out")) process.stdout.write(output);
process.exit(code);
`,
    { mode: 0o755 },
  );
  const prepareName = options.runner ? "prepare_runner" : "prepare_sut";
  const prepareStart = scriptSource.indexOf(`${prepareName}() {`);
  const systemdStart = scriptSource.indexOf(
    options.runner ? "\n  printf 'Defaults:" : '\n  loginctl enable-linger "$SUT_USER"',
    prepareStart,
  );
  expect(prepareStart).toBeGreaterThan(0);
  expect(systemdStart).toBeGreaterThan(prepareStart);
  const preparation = scriptSource.slice(prepareStart, systemdStart);
  const result = shell(
    `
id() {
  [[ "\${1:-}" == -u ]] || return 1
  if [[ "$2" == openclaw-bench ]]; then printf '12346\\n'; else printf '12345\\n'; fi
}
useradd() { :; }
install() { :; }
chmod() { :; }
find() { :; }
runuser() {
  [[ "$1:$2:$3:$4:$5:$6:$7" == "-u:$ROLE:--:/usr/bin/env:-C:/home/$ROLE:-i" ]] || exit 90
  [[ "\${*: -3}" != "sudo -n true" ]] || return 1
  shift 7
  local arg args=()
  for arg in "$@"; do
    [[ "$arg" != curl ]] || arg="$ROOT/bin/curl"
    args+=("$arg")
  done
  /usr/bin/env -i "\${args[@]}"
}
command() {
  [[ "$1:$2" != "-v:$MISSING_TOOL" ]] || return 1
  builtin command "$@"
}
rule() {
  printf '%s\\n' "$*" >> "$ROOT/rules"
  [[ "$FAULT" != "$1:$2" ]]
}
iptables() { rule 4 "$@"; }
ip6tables() { rule 6 "$@"; }
${preparation}
}
${prepareName}
printf handoff > "$ROOT/handoff"
`,
    {
      HOME: root,
      PATH: `${bin}:/usr/bin:/bin`,
      ROOT: root,
      ROLE: options.runner ? "openclaw-bench" : "openclaw-sut",
      FAULT: options.fault ?? "",
      MISSING_TOOL: options.fault?.startsWith("missing:")
        ? options.fault.slice("missing:".length)
        : "",
      HTTP_PROXY: "http://proxy.invalid",
      HTTPS_PROXY: "http://proxy.invalid",
      ALL_PROXY: "http://proxy.invalid",
    },
    [],
    5000,
  );
  return {
    result,
    handoff: existsSync(join(root, "handoff")),
    rules: linesIfPresent(join(root, "rules")),
    probes: linesIfPresent(join(root, "curl-calls")).map(
      (line) => JSON.parse(line) as { args: string[]; env: Record<string, string> },
    ),
  };
}

describe("OpenClaw performance Crabbox boundary", () => {
  it.each([false, true])(
    "requires verified dual-stack IMDS denial before handoff (runner=%s)",
    (runner) => {
      const run = prepareSut({ runner });
      expect(run.result.status, run.result.stderr).toBe(0);
      expect(run.handoff).toBe(true);
      expect(run.rules).toEqual(
        [
          [4, "169.254.169.254/32"],
          [4, "169.254.170.2/32"],
          [6, "fd00:ec2::254/128"],
        ].flatMap(([family, destination]) =>
          ["-I", "-C"].map(
            (operation) =>
              `${family} ${operation} OUTPUT -m owner --uid-owner ${runner ? 12346 : 12345} -d ${destination} -j REJECT`,
          ),
        ),
      );
      const urls = [
        "http://169.254.169.254/latest/meta-data/",
        "http://[fd00:ec2::254]/latest/meta-data/",
      ];
      const probes = run.probes.filter(({ args }) => !args.includes("--version"));
      expect(probes).toHaveLength(urls.length);
      for (const [index, probe] of probes.entries()) {
        expect(probe.args).toEqual(
          `-q -${index === 0 ? 4 : 6} --noproxy * --silent --connect-timeout 1 --max-time 2 --output /dev/null --write-out %{http_code} ${urls[index]}`.split(
            " ",
          ),
        );
        expect(probe.env).toMatchObject({
          HOME: `/home/openclaw-${runner ? "bench" : "sut"}`,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
        });
        expect(Object.keys(probe.env).some((key) => /proxy/i.test(key))).toBe(false);
      }
    },
  );

  it.each([
    ...["6:-I", "6:-C"].map((fault) => ({ name: fault, fault })),
    ...["iptables", "curl"].map((tool) => ({
      name: `missing ${tool}`,
      fault: `missing:${tool}`,
    })),
    { name: "curl ipv6", fault: "ipv6" },
    { name: "IPv6 HTTP 401", family: 6, output: "401", code: 0 },
    { name: "IPv6 curl exit 0", code: 0 },
    { name: "IPv4 timeout", family: 4, code: 28 },
    { name: "HTTP response despite connection failure", output: "401", code: 7 },
    { name: 'malformed status "000\\n"', output: "000\n" },
  ])("blocks IMDS preparation without candidate handoff: $name", (options) => {
    const run = prepareSut(options);
    expect(run.result.error).toBeUndefined();
    expect(run.result.status, run.result.stderr).not.toBe(0);
    expect(run.handoff).toBe(false);
    if ("fault" in options) {
      expect(run.probes.filter(({ args }) => !args.includes("--version"))).toEqual([]);
    }
  });

  it.each(["regular", "hardlink", "redirected-parent", "existing-output", "reserved-cli"])(
    "collects only bounded diagnostic bytes without candidate PATH: %s",
    (kind) => {
      const root = tempDirs.make("performance-diagnostic-collector-");
      const source = join(root, "candidate");
      const destination = join(root, "runner");
      const subtree = kind.startsWith("reserved-")
        ? ".artifacts/openclaw-performance/source/mock-provider"
        : ".artifacts/source";
      const relative = `${subtree}/${kind === "reserved-cli" ? "cli-startup.json" : "profile.json"}`;
      mkdirSync(join(source, subtree), { recursive: true });
      mkdirSync(destination);
      const input = join(source, relative);
      writeFileSync(input, '{"diagnostic":true}');
      if (kind === "hardlink") {
        linkSync(input, join(root, "other-link"));
      } else if (kind === "redirected-parent") {
        mkdirSync(join(root, "redirect"));
        symlinkSync(join(source, ".artifacts"), join(root, "redirect/.artifacts"));
      } else if (kind === "existing-output") {
        mkdirSync(join(destination, ".artifacts/source"), { recursive: true });
        writeFileSync(join(destination, relative), "runner-owned");
      }
      const result = shell(
        `
as_sut() {
  case "$1" in
    /usr/bin/realpath) shift; command realpath "$@" ;;
    /usr/bin/find) shift; /usr/bin/find "$@" ;;
    /usr/bin/stat)
      if [[ "$PLATFORM" == darwin ]]; then
        field="$3"; shift 3
        case "$field" in %h) /usr/bin/stat -f %l "$@" ;; %s) /usr/bin/stat -f %z "$@" ;; *) exit 93 ;; esac
      else "$@"; fi ;;
    *) printf 'candidate PATH would execute: %s\\n' "$1" >&2; exit 94 ;;
  esac
}
install() {
  "$NODE" -e 'const fs=require("node:fs"),p=require("node:path"),a=process.argv.slice(1); fs.mkdirSync(p.dirname(a.at(-1)),{recursive:true}); fs.copyFileSync(a.at(-2),a.at(-1));' -- "$@"
}
chown() { :; }
collect_diagnostics "$SOURCE" "$DESTINATION" "$SUBTREE"
`,
        {
          PATH: process.env.PATH,
          NODE: process.execPath,
          PLATFORM: process.platform,
          SOURCE: kind === "redirected-parent" ? join(root, "redirect") : source,
          DESTINATION: destination,
          SUBTREE: subtree,
        },
      );
      expect(result.status, result.stderr).toBe(kind === "regular" ? 0 : 1);
      if (kind === "regular") {
        expect(readFileSync(join(destination, relative), "utf8")).toBe('{"diagnostic":true}');
      } else if (kind === "existing-output") {
        expect(readFileSync(join(destination, relative), "utf8")).toBe("runner-owned");
      } else {
        expect(existsSync(join(destination, relative))).toBe(false);
      }
      expect(result.stderr).not.toContain("candidate PATH would execute");
      if (kind.startsWith("reserved-")) {
        expect(result.stderr).toContain("cannot supply runner measurement files");
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "prepares private collector-owned export ancestors before sudo",
    () => {
      const root = tempDirs.make("openclaw-performance-export-owner-");
      const script = join(root, ".crabbox/scripts/harness.sh");
      const bin = join(root, "bin");
      mkdirSync(join(root, ".crabbox/scripts"), { recursive: true });
      mkdirSync(bin);
      writeFileSync(
        script,
        readFileSync(SCRIPT, "utf8").replace(
          '"/work/crabbox/$CRABBOX_LEASE_ID/openclaw"',
          JSON.stringify(root),
        ),
      );
      writeFileSync(join(bin, "sudo"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const result = spawnSync(
        "bash",
        [
          script,
          "remote",
          "source",
          "a".repeat(40),
          "b".repeat(40),
          "fixture",
          "diagnostic",
          "1",
          "false",
          "1",
          "1",
          "fixture-client",
          "mock-model",
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            CRABBOX_LEASE_ID: "cbx_0123456789ab",
            CRABBOX_RUN_ID: "run_fixture",
            HOME: root,
          },
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      for (const path of [
        ".artifacts",
        ".artifacts/performance-crabbox",
        ".artifacts/performance-crabbox/source",
      ]) {
        const metadata = statSync(join(root, path));
        expect(metadata.uid).toBe(process.getuid?.());
        expect(metadata.mode & 0o777).toBe(0o700);
      }
    },
  );

  it("uses dedicated AWS on-demand leases with no caches or forwarded environment", () => {
    expect(parse(readFileSync(CONFIG, "utf8"))).toMatchObject({
      provider: "aws",
      serverType: "c7a.24xlarge",
      capacity: { market: "on-demand" },
      cache: { pnpm: false, npm: false, docker: false, git: false, purgeOnRelease: true },
      env: { allow: ["OPENCLAW_PERFORMANCE_NO_ENV"] },
      sync: {
        gitSeed: false,
        fingerprint: false,
      },
    });
  });

  it("pins UID handoff and post-quiescence Git commands to trusted executables", () => {
    const gitCalls = scriptSource.match(/(?:as_sut|"\$executor")\s+(\S*git)\s+-C/gu) ?? [];
    expect(gitCalls.length).toBeGreaterThan(0);
    expect(gitCalls.every((call) => call.includes(" /usr/bin/git -C"))).toBe(true);
    expect(scriptSource).toContain('pkill -KILL -u "$uid"');
    expect(scriptSource).toContain('tar --no-same-owner -xJf "$node_archive"');
    expect(scriptSource).toContain('install -d -o root -g root -m 0755 "$node_root"');
  });

  it("verifies tar paths, sizes, hashes, and lease cleanup before export", () => {
    const files = fixture();
    const result = verify(files);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(files.root, files.artifact), "utf8")).toBe('{"status":"ok"}\n');
    const output = readJson(files.output);
    expect(output.lease).toEqual({
      provider: "aws",
      market: "on-demand",
      cleanupPolicy: "always",
      id: "cbx_0123456789ab",
      stopped: true,
      stopError: "",
    });
    expect(output.isolation).toMatchObject({
      tailscaleRequested: false,
      tailscaleMetadataAbsent: true,
    });
  });

  it("retains empty raw diagnostics without accepting a missing file", () => {
    const files = fixture();
    const raw = ".artifacts/qa-performance/mock-provider/raw/empty.log";
    mkdirSync(join(files.root, raw, ".."), { recursive: true });
    writeFileSync(join(files.root, raw), "");
    const evidence = readJson(files.evidence);
    evidence.artifacts.push({ path: raw, size: 0, sha256: sha256(Buffer.alloc(0)) });
    writeJson(files.evidence, evidence);
    execFileSync("tar", ["-czf", files.payload, "-C", files.root, files.artifact, raw]);
    const result = verify(files);
    expect(result.status, result.stderr).toBe(0);
    expect(statSync(join(files.root, raw)).size).toBe(0);
  });

  it("rejects artifact hash drift", () => {
    const files = fixture();
    const evidence = readJson(files.evidence) as { artifacts: Array<{ sha256: string }> };
    expectDefined(evidence.artifacts[0], "artifact evidence").sha256 = "0".repeat(64);
    writeJson(files.evidence, evidence);

    const result = verify(files);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("payload hash mismatch");
  });

  it.each(["openclawSha", "testedRef", "harnessSha", "workflow", "crabbox", "command"])(
    "rejects a payload with the wrong trusted %s",
    (field) => {
      const files = fixture();
      const evidence = readJson(files.evidence);
      if (field === "workflow") {
        evidence.workflow.runAttempt = "2";
      } else if (field === "crabbox") {
        evidence.crabbox.version = "different-client";
      } else if (field === "command") {
        evidence.command.finishedAt = "2026-08-21T00:02:00Z";
      } else {
        evidence[field] = field === "testedRef" ? "different-ref" : "d".repeat(40);
      }
      writeJson(files.evidence, evidence);
      const result = verify(files);
      expect(result.status).not.toBe(0);
      expect(existsSync(files.output)).toBe(false);
    },
  );

  it("rejects timing for a different lease", () => {
    const files = fixture();
    writeJson(files.timing, {
      leaseId: "cbx_abcdef123456",
      leaseStopped: false,
      leaseStopError: "release failed",
    });

    const result = verify(files);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Crabbox timing did not bind the expected lease");
  });
  it.skipIf(process.platform !== "linux").each(["source", "mock-provider"])(
    "records effective %s options in the exported receipt",
    (lane) => {
      const root = realpathSync(tempDirs.make("qa-payload-options-"));
      const artifact = join(root, ".artifacts/qa-performance", lane);
      const output = join(root, ".artifacts/performance-crabbox", lane);
      mkdirSync(artifact, { recursive: true });
      mkdirSync(output, { recursive: true });
      writeFileSync(join(artifact, "qa-performance.json"), "{}\n");
      const result = shell(
        `as_runner() { "$@"; }
write_payload "$LANE" "$ROOT" "$ROOT" ref sha harness workflow 1 1 crabbox version start finish release 3 true 0`,
        { ...process.env, ROOT: root, LANE: lane },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readJson(join(output, "remote-evidence.json")).command.argv).toEqual(
        lane === "source" ? ["repeat=3"] : ["profile=release", "repeat=3", "failOnRegression=true"],
      );
    },
  );
  it.each([
    { lane: "mock-provider", gate: false },
    { lane: "mock-provider", gate: true },
    { lane: "source", gate: true },
  ])(
    "runs the trusted native CLI with candidate-only transport ($lane/$gate)",
    ({ lane, gate }) => {
      const root = tempDirs.make("qa-performance-runner-");
      const bin = join(root, "bin"),
        output = join(root, "output");
      mkdirSync(bin);
      mkdirSync(join(root, "harness"));
      writeFileSync(
        join(bin, "node"),
        `#!${process.execPath}
const fs=require("node:fs");
fs.writeFileSync(process.env.CAPTURE,JSON.stringify({args:process.argv.slice(2),transport:JSON.parse(process.env.OPENCLAW_PERFORMANCE_TRANSPORT_JSON),cwd:process.cwd()}));
`,
        { mode: 0o755 },
      );
      const result = shell(
        `
candidate_transport() { printf '{"binary":"candidate-node","prefix":["sudo","-u","openclaw-sut"]}'; }
run_qa "$LANE" "$ROOT/target" "$ROOT/harness" "$ROOT/output" release 3 "$GATE" fixture-model
`,
        {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ROOT: root,
          GATE: String(gate),
          LANE: lane,
          CAPTURE: join(root, "capture.json"),
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readJson(join(root, "capture.json"))).toEqual({
        args: [
          "--import",
          join(root, "harness/scripts/tsx.mjs"),
          join(root, "harness/scripts/qa-performance.mts"),
          "--target-root",
          join(root, "target"),
          "--output-dir",
          output,
          "--repeat",
          "3",
          "--model",
          "fixture-model",
          ...(lane === "source"
            ? ["--lane", "source"]
            : ["--profile", "release", "--lane", "mock-provider", ...(gate ? ["--gate"] : [])]),
        ],
        transport: { binary: "candidate-node", prefix: ["sudo", "-u", "openclaw-sut"] },
        cwd: join(root, "harness"),
      });
    },
  );
});

it("verifies the sealed harness with the control identity, not runner Git", () => {
  const root = tempDirs.make("qa-harness-owner-");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  execFileSync("/usr/bin/git", ["-C", root, "init", "-q"], { env });
  execFileSync(
    "/usr/bin/git",
    [
      "-C",
      root,
      "-c",
      "user.name=QA Fixture",
      "-c",
      "user.email=qa@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ],
    { env },
  );
  const sha = execFileSync("/usr/bin/git", ["-C", root, "rev-parse", "HEAD"], {
    env,
    encoding: "utf8",
  }).trim();
  const lines = scriptSource.split("\n");
  const index = lines.findIndex((line) => line.includes('git -C "$harness" rev-parse HEAD'));
  expect(index).toBeGreaterThan(0);
  const result = shell(`as_runner() { return 128; }\n${lines.slice(index, index + 2).join("\n")}`, {
    ...env,
    harness: root,
    workflow_sha: sha,
  });
  expect(result.status, result.stderr).toBe(0);
});

describe("native isolated runner adapter", () => {
  it.each([
    { workloadExit: 23, exportFailure: "none", chownExit: 0, expectedExit: 23 },
    { workloadExit: 23, exportFailure: "symlink", chownExit: 0, expectedExit: 23 },
    { workloadExit: 0, exportFailure: "symlink", chownExit: 0, expectedExit: 1 },
    { workloadExit: 23, exportFailure: "oversized", chownExit: 0, expectedExit: 23 },
    { workloadExit: 0, exportFailure: "oversized", chownExit: 0, expectedExit: 1 },
    { workloadExit: 23, exportFailure: "none", chownExit: 9, expectedExit: 23 },
    { workloadExit: 0, exportFailure: "none", chownExit: 9, expectedExit: 9 },
    { workloadExit: 23, exportFailure: "existing-directory", chownExit: 0, expectedExit: 23 },
    { workloadExit: 0, exportFailure: "existing-symlink", chownExit: 0, expectedExit: 1 },
  ])(
    "restores export ownership with failure precedence ($workloadExit/$exportFailure/$chownExit)",
    ({ workloadExit, exportFailure, chownExit, expectedExit }) => {
      const root = tempDirs.make("performance-native-export-");
      const home = join(root, "home");
      const workspace = join(home, "workspace");
      const tmp = join(home, "temp");
      const results = join(root, "results");
      const output = join(workspace, ".artifacts/qa-performance/source");
      const baseline = join(tmp, "baseline");
      const capture = join(root, "arguments");
      const ownershipCapture = join(root, "ownership");
      const existingOutput = exportFailure.startsWith("existing-");
      for (const dir of [
        workspace,
        tmp,
        baseline,
        join(results, ".artifacts/qa-performance/source"),
      ]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(
        join(results, ".artifacts/qa-performance/source/qa-performance.json"),
        '{"status":"fail"}\n',
      );
      writeFileSync(
        join(results, ".artifacts/qa-performance/source/qa-performance.md"),
        "failure evidence\n",
      );
      writeJson(join(results, ".artifacts/qa-performance/source/workload-execution.json"), {
        exitCode: workloadExit,
      });
      if (exportFailure === "symlink") {
        symlinkSync(root, join(results, ".artifacts/qa-performance/source/escape"), "dir");
      } else if (exportFailure === "oversized") {
        writeFileSync(join(results, ".artifacts/qa-performance/source/oversized"), "fixture");
      } else if (existingOutput) {
        const retained = exportFailure === "existing-symlink" ? join(root, "retained") : output;
        mkdirSync(retained, { recursive: true });
        writeFileSync(join(retained, "sentinel"), "controller-owned");
        if (exportFailure === "existing-symlink") {
          mkdirSync(join(output, ".."), { recursive: true });
          symlinkSync(retained, output, "dir");
        }
      }
      const result = shell(
        `
require_installed_root_harness() { :; }
run_isolated_performance() {
  printf '%s\\n' "$@" > "$CAPTURE"
  results="$FIXTURE_RESULTS"
}
install() {
  if [[ "$1" == -d ]]; then mkdir -p "\${!#}"; return; fi
  mkdir -p "$(dirname "\${!#}")"
  cp "\${@: -2}"
}
file_size() {
  if [[ "\${1##*/}" == oversized ]]; then printf '50000001\\n'; else wc -c < "$1"; fi
}
stat() {
  [[ "$1:$2:$3" == "-c:%u:%g:$CONTROL_HOME" ]] || return 92
  printf '%s:%s\\n' "$(id -u)" "$(id -g)"
}
chown() { printf '%s\\n' "$@" > "$OWNERSHIP_CAPTURE"; return "$CHOWN_EXIT"; }
native_main source "$(printf 'a%.0s' {1..40})" "$(printf 'b%.0s' {1..40})" release 3 true "$OUTPUT" "$BASELINE" "$CONTROL_HOME" "$CONTROL_TMP" fixture-model "$WORKSPACE"
`,
        {
          ...process.env,
          CAPTURE: capture,
          OWNERSHIP_CAPTURE: ownershipCapture,
          CHOWN_EXIT: String(chownExit),
          FIXTURE_RESULTS: results,
          OUTPUT: output,
          BASELINE: baseline,
          CONTROL_HOME: home,
          CONTROL_TMP: tmp,
          WORKSPACE: workspace,
        },
      );
      expect(result.status, result.stderr).toBe(expectedExit);
      if (exportFailure === "symlink") {
        expect(result.stderr).toContain("links or special files are forbidden");
      } else if (exportFailure === "oversized") {
        expect(result.stderr).toContain("artifact tree exceeds payload limit");
      } else if (existingOutput) {
        expect(result.stderr).toContain("artifact destination already exists");
        expect(readFileSync(join(output, "sentinel"), "utf8")).toBe("controller-owned");
      } else {
        expect(readJson(join(output, "qa-performance.json"))).toEqual({ status: "fail" });
        expect(readFileSync(join(output, "qa-performance.md"), "utf8")).toBe("failure evidence\n");
      }
      if (existingOutput) {
        expect(existsSync(ownershipCapture)).toBe(false);
      } else {
        expect(readFileSync(ownershipCapture, "utf8").trim().split("\n")).toEqual([
          "-R",
          `${process.getuid?.()}:${process.getgid?.()}`,
          output,
        ]);
      }
      expect(readFileSync(capture, "utf8").trim().split("\n")).toEqual([
        "source",
        "a".repeat(40),
        "b".repeat(40),
        "release",
        "3",
        "true",
        "fixture-model",
        realpathSync(baseline),
      ]);
    },
  );

  it.each(["symlink", "oversized"])("rejects %s artifact inputs", (kind) => {
    const root = tempDirs.make("performance-native-copy-");
    const source = join(root, "source");
    mkdirSync(source);
    if (kind === "symlink") {
      symlinkSync(root, join(source, "escape"), "dir");
    } else {
      writeFileSync(join(source, "oversized"), "1234");
    }
    const result = shell(
      `
install() { mkdir -p "\${!#}"; }
file_size() { printf '%s\\n' 50000001; }
copy_artifact_tree "$SOURCE" "$DESTINATION"
`,
      { ...process.env, SOURCE: source, DESTINATION: join(root, "output") },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      kind === "symlink" ? "links or special files" : "exceeds payload limit",
    );
  });
});

it("projects source Gateway config paths into the SUT-owned workspace", () => {
  const root = tempDirs.make("performance-source-config-");
  const evaluator = join(root, "evaluator");
  const config = join(evaluator, "openclaw.json");
  const capture = join(root, "config.json");
  const scope = "11111111-2222-4333-8444-555555555555";
  mkdirSync(evaluator);
  writeJson(config, {
    agents: {
      defaults: { workspace: join(evaluator, "workspace") },
      entries: { qa: { model: "mock-openai/fixture" } },
    },
    logging: { file: join(evaluator, "workspace/logs/gateway.log") },
    gateway: { auth: { token: "fixture-token" } },
  });
  const result = shell(
    `
as_candidate() { if [[ "$1" == tee ]]; then cat > "$CAPTURE"; fi; }
candidate_gateway_proxy /candidate/dist/index.js gateway run
`,
    {
      ...process.env,
      CAPTURE: capture,
      OPENCLAW_CONFIG_PATH: config,
      OPENCLAW_QA_TEMP_ROOT: evaluator,
      OPENCLAW_QA_SOURCE_RUNTIME_ID: scope,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const projected = `/home/openclaw-sut/qa-source-runtime/${scope}`;
  expect(readJson(capture)).toEqual({
    agents: {
      defaults: { workspace: `${projected}/workspace` },
      entries: { qa: { model: "mock-openai/fixture" } },
    },
    logging: { file: `${projected}/workspace/logs/gateway.log` },
    gateway: { auth: { token: "fixture-token" } },
  });
});
