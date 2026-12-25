import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readStandaloneInstaller } from "../../scripts/lib/standalone-installers.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { makeStoredZip } from "./actions-artifact-zip.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const installer = readStandaloneInstaller(process.cwd(), "install.sh");
const node = requireNodeTool("node");
const version = "2026.10.1";
const prerelease = "2026.12.17-rc-hotfix.1";
const revision = "1.4.3-canary.1+abcdef123";
const tag = "openclaw-fixture";
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function executable(path: string, source: string) {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

function fixture(homeName = "home", interactive = false) {
  const root = tempDirs.make("install-bun-");
  const bin = join(root, "bin");
  const home = join(root, homeName);
  const tmp = join(root, "tmp");
  for (const path of [bin, home, tmp, join(root, "bun-linux-x64")]) {
    mkdirSync(path);
  }
  const bun = join(root, "bun-linux-x64", "bun");
  executable(
    bun,
    `#!/bin/bash
set -eu
case "$1" in
  --revision) echo '${revision}' ;;
  pm) echo "$HOME/.bun/bin" ;;
  -e)
    if [[ "$2" == *'require("bun:sqlite")'* && "\${OPENCLAW_SQLITE_LIBRARY:-}" == "$FIXTURE_ROOT/bun.zip" ]]; then exit 0; fi
    exec "$REAL_NODE" "$@" ;;
  add)
    printf 'add:%s launcher:%s\\n' "$*" "$OPENCLAW_PACKAGE_BUN_LAUNCHER" >> "$FIXTURE_ROOT/effects"
    if command -v node >/dev/null; then echo 'Node visible during Bun install' >&2; exit 77; fi
    if [[ -f "$HOME/.bun/bin/openclaw" && ! -L "$HOME/.bun/bin/openclaw" ]]; then echo 'error: failed to link openclaw: EEXIST' >&2; exit 1; fi
    if [[ "\${FAIL_BUN_ADD:-0}" == 1 ]]; then exit 79; fi
    mkdir -p "$HOME/.bun/bin" "$HOME/package/scripts/lib" "$HOME/package/dist"
    printf '{"buildId":"candidate"}' > "$HOME/package/dist/build-info.json"
    if [[ "\${OMIT_PACKAGE_PIN:-0}" != 1 ]]; then
      cp "$FIXTURE_ROOT/\${PACKAGE_PIN:-pin.json}" "$HOME/package/scripts/lib/openclaw-bun.json"
    fi
    printf '{"name":"openclaw"}' > "$HOME/package/package.json"
    touch "$HOME/package/openclaw.mjs"
    cp "$LAUNCHER_SOURCE" "$HOME/package/scripts/lib/bun-cli-launcher.mjs"
    ln -sf "$HOME/package/openclaw.mjs" "$HOME/.bun/bin/openclaw"
    "$REAL_NODE" -e 'const { installBunCliLauncher } = require(process.env.LAUNCHER_SOURCE); installBunCliLauncher({ packageRoot: process.env.HOME + "/package", bunPath: process.argv[1], binDir: process.env.HOME + "/.bun/bin" });' "$0"
    ;;
  */openclaw.mjs)
    shift
    printf 'cli:%s\\n' "$*" >> "$FIXTURE_ROOT/effects"
    case "$1" in
      --version) echo "OpenClaw \${CLI_VERSION:-${version}}" ;;
      --profile|update) printf '%s\\0' "$HOME/.bun/bin/openclaw" "$@" ;;
      config) echo "$HOME/.openclaw/openclaw.json" ;;
      daemon) printf '{"service":{"command":%s,"loaded":%s,"targetRole":"%s","runtime":{"status":"%s","state":"%s","subState":"%s"}},"gateway":{"port":28789,"portSource":"service args"}}\\n' "\${SERVICE_COMMAND:-null}" "\${SERVICE_LOADED:-false}" "\${SERVICE_ROLE:-target}" "\${SERVICE_STATUS:-unknown}" "\${SERVICE_STATE:-active}" "\${SERVICE_SUBSTATE:-running}" ;;
      onboard) mkdir -p "$HOME/.openclaw"; echo '{}' > "$HOME/.openclaw/openclaw.json" ;;
      gateway)
        case "$*" in
          'gateway install --stage-only --update-executor check')
            case "\${STAGE_SUPPORTED:-yes}" in
              no) exit 1 ;;
              linux) echo '{"originalRuntimePinBinding":true}' ;;
              yes) echo '{"launchAgentBunRuntimeRefresh":true}' ;;
            esac
            exit 0 ;;
          'gateway install '*)
            if [[ -n "\${SERVICE_ERROR:-}" ]]; then
              if [[ "$*" == *' --json' ]]; then
                "$REAL_NODE" -e 'console.log(JSON.stringify({ok: false, error: process.env.SERVICE_ERROR}))'
              else
                printf '%s\\n' "$SERVICE_ERROR" >&2
              fi
              exit 1
            fi
            if [[ "$*" == *' --stage-only --json' ]]; then
              echo "{\\"ok\\":true,\\"result\\":\\"\${STAGE_RESULT:-installed}\\"}"
            fi ;;
          'gateway status --deep --require-rpc --json')
            if [[ "\${UNHEALTHY_GATEWAY:-0}" == 1 ]]; then
              echo '{"rpc":{"ok":false,"error":"Gateway unavailable"}}'
              exit 1
            fi
            if [[ "\${SERVING_BUILD:-}" == missing ]]; then
              echo '{"rpc":{"ok":true,"server":{"version":"2026.9.9"}}}'
            else
              printf '{"service":{"loaded":true,"targetRole":"target","command":%s},"rpc":{"ok":true,"server":{"version":"%s","buildId":"%s"}}}' "\${SERVICE_COMMAND:-null}" "\${SERVING_VERSION:-${version}}" "\${SERVING_BUILD:-candidate}"
            fi ;;
          'gateway status --deep --require-rpc') [[ "\${UNHEALTHY_GATEWAY:-0}" == 0 ]] || exit 1 ;;
        esac
        printf '%s' "\${TMPDIR-unset}" > "$FIXTURE_ROOT/service-tmpdir" ;;
    esac
    ;;
  *) exit 78 ;;
esac
`,
  );
  const archiveBytes = makeStoredZip({ "bun-linux-x64/bun": readFileSync(bun, "utf8") });
  writeFileSync(join(root, "bun.zip"), archiveBytes);
  const artifact = {
    asset: "bun.zip",
    sha256: sha(archiveBytes),
    executable: "bun-linux-x64/bun",
    executableSha256: sha(readFileSync(bun)),
  };
  const pin = {
    tag,
    revision,
    artifacts: {
      ...Object.fromEntries(
        ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"].map((platform) => [
          platform,
          artifact,
        ]),
      ),
      ...Object.fromEntries(
        ["windows-x64", "windows-arm64"].map((platform) => [
          platform,
          {
            ...artifact,
            executable: `bun-${platform}/bun.exe`,
            authenticodeSigned: true,
            testOnly: false,
          },
        ]),
      ),
    },
  };
  writeFileSync(join(root, "pin.json"), JSON.stringify(pin));
  writeFileSync(join(root, "registry.json"), JSON.stringify({ latest: version, beta: version }));
  executable(
    join(bin, "curl"),
    `#!/bin/bash
set -eu
out=
while [[ $# -gt 1 ]]; do
  if [[ "$1" == -o ]]; then out="$2"; shift; fi
  shift
done
printf '%s\\n' "$1" >> "$FIXTURE_ROOT/requests"
case "$1" in
  https://registry.test/-/package/openclaw/dist-tags) cp "$FIXTURE_ROOT/registry.json" "$out" ;;
  https://pin.test/v${version}/pin.json|https://pin.test/v${prerelease}/pin.json) cp "$FIXTURE_ROOT/pin.json" "$out" ;;
  https://release.test/*/bun.zip) cp "$FIXTURE_ROOT/bun.zip" "$out" ;;
  *) echo "Unexpected network request: $1" >&2; exit 90 ;;
esac
`,
  );
  executable(join(bin, "uname"), '#!/bin/sh\necho "${FIXTURE_ARCH:-x86_64}"\n');
  executable(join(bin, "getconf"), '#!/bin/sh\n[ "${FIXTURE_MUSL:-0}" = 0 ]\n');
  executable(
    join(bin, "shasum"),
    `#!/bin/bash
[[ "$1" == -a && "$2" == 256 ]] || exit 1
exec "$REAL_NODE" -e 'const fs = require("node:fs"); const { createHash } = require("node:crypto"); console.log(createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$3"
`,
  );
  executable(
    join(bin, "node"),
    '#!/bin/sh\necho forbidden-node >> "$FIXTURE_ROOT/effects"\nexit 99\n',
  );
  const script = join(root, "install.sh");
  const tty = interactive
    ? "is_promptable() { return 0; }; controlling_tty_path() { echo /dev/null; }"
    : "";
  writeFileSync(
    script,
    `${installer}\nbounded_probe_output() { shift; "$@"; }\n${tty}\nparse_args "$@"\nmain\n`,
  );
  function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    return spawnSync("/bin/bash", [script, ...args], {
      encoding: "utf8",
      env: {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        SHELL: "/bin/bash",
        TMPDIR: tmp,
        OSTYPE: "linux-gnu",
        OPENCLAW_INSTALL_SH_NO_RUN: "1",
        OPENCLAW_INSTALL_NPM_REGISTRY: "https://registry.test",
        OPENCLAW_INSTALL_BUN_PIN_URL: "https://pin.test/v{version}/pin.json",
        OPENCLAW_INSTALL_BUN_RELEASE_BASE_URL: "https://release.test",
        FIXTURE_ROOT: root,
        REAL_NODE: node,
        LAUNCHER_SOURCE: join(process.cwd(), "scripts/lib/bun-cli-launcher.mjs"),
        ...env,
      },
    });
  }
  return { root, home, tmp, bun, artifact, pin, run };
}

function output(result: ReturnType<ReturnType<typeof fixture>["run"]>) {
  return result.stdout + result.stderr;
}

describe("install.sh Bun runtime", () => {
  it("reinstalls its launcher and preserves it on package failure or foreign content", () => {
    const f = fixture("home with spaces");
    const args = ["--runtime", "bun", "--no-onboard"];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = f.run(args);
      expect(result.status, output(result)).toBe(0);
    }
    const launcher = join(f.home, ".bun/bin/openclaw");
    const installed = readFileSync(launcher, "utf8");
    const failed = f.run(args, { FAIL_BUN_ADD: "1" });
    expect(failed.status, output(failed)).toBe(79);
    expect(readFileSync(launcher, "utf8")).toBe(installed);
    writeFileSync(launcher, `${installed}# user command\n`);
    const foreign = f.run(args);
    expect(foreign.status, output(foreign)).toBe(1);
    expect(readFileSync(launcher, "utf8")).toBe(`${installed}# user command\n`);
    expect(readdirSync(join(f.home, ".bun/bin"))).toEqual(["openclaw"]);
    expect(readdirSync(f.tmp)).toEqual([]);
  });

  it("rejects an archive-shaped registry version before downloading a runtime", () => {
    const f = fixture();
    writeFileSync(join(f.root, "registry.json"), JSON.stringify({ latest: "2026.10.1-beta.TAR" }));
    const result = f.run(["--runtime", "bun", "--dry-run"]);
    expect(result.status, output(result)).toBe(1);
    expect(output(result)).toContain("Registry did not return an exact published npm version.");
    expect(readFileSync(join(f.root, "requests"), "utf8")).toBe(
      "https://registry.test/-/package/openclaw/dist-tags\n",
    );
    expect(existsSync(join(f.root, "effects"))).toBe(false);
  });

  it("rejects a renamed Bun executable before package or profile changes", () => {
    const f = fixture();
    const renamed = join(f.root, "bun-canary");
    executable(renamed, readFileSync(f.bun, "utf8"));
    const result = f.run(["--runtime", "bun", "--bun-path", renamed, "--no-onboard"], {
      SERVICE_LOADED: "true",
    });
    expect(result.status, output(result)).not.toBe(0);
    expect(output(result)).toContain("must name a bun or bun.exe executable");
    expect(existsSync(join(f.root, "effects")), output(result)).toBe(false);
    expect(existsSync(join(f.home, ".bashrc"))).toBe(false);
  });

  it.each([
    ["linux-gnu", "x86_64", "linux-x64"],
    ["linux-gnu", "aarch64", "linux-arm64"],
    ["darwin", "arm64", "darwin-arm64"],
    ["darwin", "x86_64", "darwin-x64"],
  ])("resolves metadata and previews %s/%s without installing", (os, arch) => {
    const f = fixture();
    const result = f.run(["--runtime", "bun", "--dry-run"], {
      OSTYPE: os,
      FIXTURE_ARCH: arch,
      OPENCLAW_HOME: join(f.home, "alternate"),
    });
    expect(result.status, output(result)).toBe(0);
    expect(output(result)).toContain(version);
    expect(output(result)).toContain(tag);
    expect(output(result)).toContain("bun.zip");
    expect(output(result)).toContain(
      join(f.home, "alternate", ".openclaw/tools", `bun-${tag}`, "bun"),
    );

    expect(readFileSync(join(f.root, "requests"), "utf8").split("\n").filter(Boolean)).toEqual([
      "https://registry.test/-/package/openclaw/dist-tags",
      `https://pin.test/v${version}/pin.json`,
    ]);
    expect(existsSync(join(f.root, "effects"))).toBe(false);
    expect(readdirSync(f.tmp)).toEqual([]);
  });

  it("honors environment selection and lets --runtime node retain the default dry run", () => {
    const f = fixture();
    const bun = f.run(["--dry-run"], { OPENCLAW_RUNTIME: "bun", OPENCLAW_BUN_PATH: f.bun });
    expect(bun.status, output(bun)).toBe(0);
    expect(output(bun)).toContain(f.bun);
    const plain = f.run(["--dry-run"]);
    const explicit = f.run(["--runtime", "node", "--dry-run"], { OPENCLAW_RUNTIME: "bun" });
    for (const result of [plain, explicit]) {
      expect(result.status, output(result)).toBe(0);
      expect(output(result)).toContain("Install method:");
      expect(output(result)).not.toContain("Bun pin:");
    }
  });

  it.each([
    [["--runtime", "bun", "--install-method", "git"], {}, "cannot build git"],
    [["--runtime", "bun"], { FIXTURE_ARCH: "armv7l" }, "x64/arm64"],
    [["--runtime", "bun"], { FIXTURE_MUSL: "1" }, "glibc Linux"],
    [["--runtime", "bun"], { OSTYPE: "msys" }, "Unsupported operating system"],
    [["--runtime", "bun", "--version", "./local.tgz"], {}, "published npm version"],
    [["--runtime", "bun", "--version", "github:openclaw/openclaw"], {}, "published npm version"],
    [["--runtime", "bun", "--bun-path", "relative/bun"], {}, "absolute, executable"],
  ] as const)("refuses invalid requests: %j", (args, env, message) => {
    const f = fixture();
    const result = f.run([...args, "--dry-run"], env);
    expect(result.status, output(result)).not.toBe(0);
    expect(output(result)).toContain(message);
    expect(existsSync(join(f.root, "effects"))).toBe(false);
  });

  it.each([
    "{",
    '{"latest":"2026.10.1","latest":"2026.10.2"}',
    '{"latest":"../bad"}',
    '{"nested":{"latest":"2026.10.1"}}',
    '{"latest":"2026.10.1",}',
    '{"latest":"2026.10.1","unknown":[]}',
    String.raw`{"latest":"2026.10.\u0031"}`,
  ])("refuses invalid or ambiguous registry metadata: %s", (json) => {
    const f = fixture();
    writeFileSync(join(f.root, "registry.json"), json);
    const result = f.run(["--runtime", "bun", "--dry-run"]);
    expect(result.status, output(result)).not.toBe(0);
    expect(existsSync(join(f.root, "effects"))).toBe(false);
  });

  it.each(["archive", "executable", "revision", "missing artifact"])(
    "refuses a bad %s before executing a package",
    (fault) => {
      const f = fixture();
      if (fault === "archive") {
        f.artifact.sha256 = "0".repeat(64);
      }
      if (fault === "executable") {
        f.artifact.executableSha256 = "0".repeat(64);
      }
      if (fault === "revision") {
        f.pin.revision = "1.4.3-canary.1+000000000";
      }
      if (fault === "missing artifact") {
        delete f.pin.artifacts["linux-x64"];
      }
      writeFileSync(join(f.root, "pin.json"), JSON.stringify(f.pin));
      const result = f.run(["--runtime", "bun", "--no-onboard"]);
      expect(result.status, output(result)).not.toBe(0);
      expect(output(result)).toMatch(/checksum mismatch|fork pin|Missing or invalid Bun pin/);
      expect(existsSync(join(f.root, "effects"))).toBe(false);
      expect(readdirSync(f.tmp)).toEqual([]);
      const target = join(f.home, ".openclaw/tools", `bun-${tag}`);
      if (existsSync(target)) {
        expect(readdirSync(target)).toEqual([]);
      }
    },
  );

  it.each(process.platform === "linux" ? ["target", "diagnostic-only"] : ["diagnostic-only"])(
    "offers setup without probing or activating a %s service in a restart loop",
    (role) => {
      const f = fixture("home with spaces");
      const result = f.run(["--runtime", "bun", "--verify"], {
        OSTYPE: role === "diagnostic-only" ? "darwin" : "linux-gnu",
        OPENCLAW_SQLITE_LIBRARY: join(f.root, "bun.zip"),
        SERVICE_COMMAND: '{"programArguments":["node"]}',
        SERVICE_LOADED: String(role === "diagnostic-only"),
        SERVICE_ROLE: role,
        SERVICE_STATE: "activating",
        SERVICE_SUBSTATE: "auto-restart",
      });
      expect(result.status, output(result)).toBe(0);
      const launcher = join(f.home, ".bun/bin/openclaw").replaceAll(" ", "\\ ");
      expect(output(result)).toContain(`Run: ${launcher} onboard --skip-daemon`);
      expect(readFileSync(join(f.root, "effects"), "utf8")).not.toMatch(/cli:(gateway |onboard )/);
    },
  );

  it.each([false, true])(
    "installs and re-pins with an unsafe shell profile: %s",
    (unsafeProfile) => {
      const f = fixture();
      const outsideProfile = join(f.root, "outside-profile");
      if (unsafeProfile) {
        writeFileSync(outsideProfile, "# untouched\n");
        symlinkSync(outsideProfile, join(f.home, ".profile"));
      }
      writeFileSync(
        join(f.home, ".bashrc"),
        `export PATH="${f.home}/.bun/bin:$PATH"\nexport PATH="/old/node/bin:$PATH"\n`,
      );
      const result = f.run(["--runtime", "bun", "--version", "beta", "--no-onboard"], {
        SERVICE_LOADED: "true",
      });
      expect(result.status, output(result)).toBe(0);
      if (unsafeProfile) {
        expect(output(result)).toContain("Refusing profile symlink outside your home");
        expect(output(result)).toContain(`export PATH="${f.home}/.bun/bin:$PATH"`);
        expect(readFileSync(outsideProfile, "utf8")).toBe("# untouched\n");
      }
      const target = join(f.home, ".openclaw/tools", `bun-${tag}`, "bun");
      expect(sha(readFileSync(target))).toBe(f.artifact.executableSha256);
      expect(readFileSync(join(f.root, "service-tmpdir"), "utf8")).toBe(f.tmp);
      expect(readFileSync(join(f.root, "effects"), "utf8")).toContain(
        `cli:gateway install --runtime bun --runtime-path ${target} --force --port 28789 --stage-only`,
      );
      expect(readFileSync(join(f.home, ".bashrc"), "utf8").trim().split("\n").at(-1)).toBe(
        `export PATH="${f.home}/.bun/bin:$PATH"`,
      );
      f.pin.tag = "openclaw-new-pin";
      writeFileSync(join(f.root, "pin.json"), JSON.stringify(f.pin));
      const updated = f.run(["--runtime", "bun", "--no-onboard"], { SERVICE_LOADED: "true" });
      expect(updated.status, output(updated)).toBe(0);
      const updatedTarget = join(f.home, ".openclaw/tools/bun-openclaw-new-pin/bun");
      expect(readFileSync(join(f.root, "effects"), "utf8")).toContain(
        `cli:gateway install --runtime bun --runtime-path ${updatedTarget} --force --port 28789`,
      );
      expect(readdirSync(f.tmp)).toEqual([]);
    },
  );

  it.each([
    ["running", "running", "yes", "installed", "restart --preserve-definition"],
    ["running", "running", "yes", "installed", "restart --preserve-definition", "previous"],
    ["running", "running", "linux", "", "", "previous"],
    ["running", "running", "yes", "installed", "restart --preserve-definition", "retained"],
    ["running", "running", "yes", "installed", "restart --preserve-definition", "unknown-owner"],
    ["running", "running", "yes", "installed", "restart --preserve-definition", "missing"],
    ["running", "unloaded", "yes", "installed", "start"],
    ["running", "disabled", "yes", "installed", ""],
    ["running", "unreadable", "no", "", ""],
    ["running", "running", "yes", "already-installed", ""],
    ["running", "unloaded", "linux", "", "start"],
    ["stopped", "stopped", "yes", "installed", ""],
    ["stopped", "unloaded", "no", "", ""],
    ["stopped", "stopped", "linux", "", ""],
    ["missing", "unloaded", "yes", "installed", ""],
  ])(
    "refreshes the Gateway observed %s, then %s, with %s support (%s, %s, serving=%s)",
    (before, after, support, result, resume, servingBuild = "candidate") => {
      const f = fixture("home with spaces");
      if (before !== "missing") {
        executable(
          join(f.root, "bin/openclaw"),
          `#!/bin/sh\necho '{"service":{"loaded":${before === "running"},"runtime":{"status":"${before}"}}}'\n`,
        );
      }
      const policy = after === "disabled" || after === "unreadable" ? after : "enabled";
      const unloaded = after === "unloaded" || policy !== "enabled";
      const printDisabled =
        policy === "unreadable" ? "exit 1" : `echo '"ai.openclaw.work" => ${policy}'`;
      executable(join(f.root, "bin/launchctl"), `#!/bin/sh\n${printDisabled}\n`);
      const profile = ["previous", "unknown-owner"].includes(servingBuild) ? "work" : undefined;
      const prefix = join(f.home, profile ? ".openclaw-work" : ".openclaw", "git-install");
      const resident = join(prefix, "openclaw-launcher.mjs");
      const run = f.run(["--runtime", "bun", "--no-onboard"], {
        OSTYPE: "darwin",
        OPENCLAW_PROFILE: profile,
        OPENCLAW_SQLITE_LIBRARY: join(f.root, "bun.zip"),
        SERVICE_COMMAND: JSON.stringify({
          sourcePath: "/Library/LaunchAgents/ai.openclaw.work.plist",
          programArguments:
            servingBuild === "unknown-owner" ? undefined : [node, resident, "gateway", "run"],
        }),
        SERVICE_STATUS: unloaded ? "stopped" : after,
        SERVICE_LOADED: String(!unloaded),
        STAGE_SUPPORTED: support,
        STAGE_RESULT: result,
        SERVING_BUILD: servingBuild,
        SERVING_VERSION: servingBuild === "retained" ? "2026.11.1" : "2026.9.9",
      });
      if (servingBuild !== "candidate") {
        expect(run.status, output(run)).toBe(1);
        expect(output(run)).toContain(
          `Installed build: candidate\nServing build: ${servingBuild === "missing" ? "unknown" : servingBuild}`,
        );
        const hint =
          output(run).match(
            /Run (.+) to (?:try switching|see which installation manages the Gateway)\./u,
          )?.[1] ?? "";
        mkdirSync(prefix, { recursive: true });
        writeFileSync(resident, 'process.stdout.write(process.argv.join("\\0") + "\\0");');
        const pasted = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", hint], {
          encoding: "utf8",
          env: { HOME: f.home, FIXTURE_ROOT: f.root, PATH: "/usr/bin:/bin" },
        });
        expect(pasted.status, pasted.stderr).toBe(0);
        const update = profile ? ["--profile", profile, "update"] : ["update"];
        const target = `file:${join(f.home, "package")}`;
        expect(pasted.stdout.split("\0").slice(0, -1)).toEqual(
          servingBuild === "missing" || servingBuild === "unknown-owner"
            ? [join(f.home, ".bun/bin/openclaw"), ...update, "status"]
            : [
                ...(profile ? [join(f.home, ".bun/bin/openclaw")] : [realpathSync(node), resident]),
                ...update,
                "--tag",
                target,
              ],
        );
        if (profile) {
          expect(output(run)).toContain("--profile work gateway status --deep --require-rpc");
        }
        return;
      }
      expect(run.status, output(run)).toBe(policy === "unreadable" ? 1 : 0);
      const calls = readFileSync(join(f.root, "effects"), "utf8")
        .split("\n")
        .filter(
          (line) => line.startsWith("cli:gateway ") && !line.endsWith(" --update-executor check"),
        );
      expect(calls).toEqual([
        ...(support === "yes"
          ? [
              `cli:gateway install --runtime bun --runtime-path ${join(f.home, ".openclaw/tools", `bun-${tag}`, "bun")} --force --stage-only --json`,
            ]
          : []),
        ...(resume ? [`cli:gateway ${resume}`] : []),
        ...(before === "running" && policy === "enabled"
          ? [
              `cli:gateway status --deep --require-rpc${result === "already-installed" ? "" : " --json"}`,
            ]
          : []),
      ]);
    },
  );

  it.runIf(process.platform === "linux")(
    "keeps a healthy running service with an older CLI",
    () => {
      const f = fixture();
      mkdirSync(join(f.home, ".openclaw"));
      writeFileSync(join(f.home, ".openclaw/openclaw.json"), "{}");
      const run = f.run(["--runtime", "bun", "--no-onboard"], {
        SERVICE_LOADED: "true",
        STAGE_SUPPORTED: "no",
      });
      expect(run.status, output(run)).toBe(0);
      const calls = readFileSync(join(f.root, "effects"), "utf8");
      expect(calls).not.toMatch(/cli:gateway (start|restart|install --runtime)/);
      expect(calls).toContain("cli:gateway status --deep --require-rpc --json");
    },
  );

  it("fails verification when the newly onboarded Gateway is unhealthy", () => {
    const f = fixture("home", true);
    const result = f.run(["--runtime", "bun", "--verify"], {
      OSTYPE: "darwin",
      OPENCLAW_SQLITE_LIBRARY: join(f.root, "bun.zip"),
      UNHEALTHY_GATEWAY: "1",
    });
    expect(result.status, output(result)).toBe(1);
    expect(readFileSync(join(f.root, "effects"), "utf8")).toContain(
      "cli:gateway status --deep --require-rpc",
    );
  });

  it.each(["./local.tgz", "local.tgz", "local.tar.gz"])(
    "accepts an explicit fork for custom package %s",
    (spec) => {
      const f = fixture();
      const result = f.run([
        "--runtime",
        "bun",
        "--bun-path",
        f.bun,
        "--version",
        spec,
        "--no-onboard",
      ]);
      expect(result.status, output(result)).toBe(0);
      expect(existsSync(join(f.root, "requests"))).toBe(false);
    },
  );

  it.runIf(process.platform === "linux")(
    "leaves a stopped custom-config service alone without failure guidance",
    () => {
      const f = fixture();
      const result = f.run(["--runtime", "bun", "--no-onboard"], {
        SERVICE_LOADED: "true",
        SERVICE_STATE: "inactive",
        SERVICE_ERROR:
          "Gateway install blocked: Error: service management skipped: non-default state dir or config path.",
      });
      expect(result.status, output(result)).toBe(0);
      expect(output(result)).toContain("nothing needs fixing");
      expect(output(result)).not.toContain("Could not refresh");
      expect(existsSync(join(f.root, "service-tmpdir"))).toBe(false);
    },
  );

  it("leaves a running macOS Gateway alone when its config is outside the service scope", () => {
    const f = fixture();
    executable(
      join(f.root, "bin/openclaw"),
      `#!/bin/sh\necho '{"service":{"loaded":true,"runtime":{"status":"running"}}}'\n`,
    );
    const run = f.run(["--runtime", "bun", "--no-onboard"], {
      OSTYPE: "darwin",
      OPENCLAW_SQLITE_LIBRARY: join(f.root, "bun.zip"),
      SERVICE_ERROR:
        "Gateway install blocked: service management skipped: non-default state dir or config path.",
    });
    expect(run.status, output(run)).toBe(0);
    expect(output(run)).toContain("nothing needs fixing");
    expect(readFileSync(join(f.root, "effects"), "utf8")).not.toMatch(
      /cli:gateway (start|restart|status)/,
    );
  });

  it("keeps TMPDIR unset for service installation when the caller omits it", () => {
    const f = fixture();
    const result = f.run(["--runtime", "bun", "--no-onboard"], {
      SERVICE_LOADED: "true",
      TMPDIR: undefined,
    });
    expect(result.status, output(result)).toBe(0);
    expect(readFileSync(join(f.root, "service-tmpdir"), "utf8")).toBe("unset");
  });

  it.each(["tag", "revision", "asset", "executable", "sha256", "executableSha256"])(
    "refuses installed pin drift in %s before launching the CLI",
    (field) => {
      const f = fixture();
      const changed = structuredClone(f.pin);
      if (field === "tag" || field === "revision") {
        changed[field] = "changed";
      } else {
        changed.artifacts["linux-x64"] = { ...f.artifact, [field]: "changed" };
      }
      writeFileSync(join(f.root, "other-pin.json"), JSON.stringify(changed));
      const result = f.run(["--runtime", "bun", "--bun-path", f.bun, "--no-onboard"], {
        PACKAGE_PIN: "other-pin.json",
      });
      expect(result.status, output(result)).not.toBe(0);
      expect(output(result)).toContain("Installed package Bun pin differs");
      expect(readFileSync(join(f.root, "effects"), "utf8")).not.toContain("cli:");
    },
  );

  it("checks an explicit binary checksum before executing even --revision", () => {
    const f = fixture();
    const unverified = join(f.root, "unverified-bun");
    executable(unverified, '#!/bin/sh\necho executed > "$FIXTURE_ROOT/effects"\n');
    const result = f.run(["--runtime", "bun", "--bun-path", unverified, "--dry-run"]);
    expect(result.status, output(result)).not.toBe(0);
    expect(output(result)).toContain("fork checksum");
    expect(existsSync(join(f.root, "effects"))).toBe(false);
  });

  it("installs and verifies a hyphenated Bun prerelease pin instead of beta", () => {
    const f = fixture();
    const result = f.run(
      ["--runtime", "bun", "--beta", "--version", `v${prerelease}`, "--no-onboard"],
      {
        CLI_VERSION: prerelease,
      },
    );
    expect(result.status, output(result)).toBe(0);
    expect(readFileSync(join(f.root, "effects"), "utf8")).toContain(
      `add:add -g --trust openclaw@${prerelease} launcher:`,
    );
    expect(readFileSync(join(f.root, "requests"), "utf8")).not.toContain("registry.test");
  });

  it("accepts a historical published package using its verified release tag pin", () => {
    const f = fixture();
    const result = f.run(["--runtime", "bun", "--version", version, "--no-onboard"], {
      OMIT_PACKAGE_PIN: "1",
    });
    expect(result.status, output(result)).toBe(0);
    expect(output(result).match(/Package predates its bundled Bun pin/g)).toHaveLength(1);
    expect(output(result)).toContain(`verified against the v${version} tag pin`);
    expect(readFileSync(join(f.root, "requests"), "utf8")).not.toContain("registry.test");
    expect(readFileSync(join(f.root, "effects"), "utf8")).toContain("cli:--version");
    expect(readFileSync(join(f.root, "effects"), "utf8")).not.toContain("cli:gateway");
  });

  it.each(["missing custom pin", "wrong published version"])("refuses %s", (fault) => {
    const f = fixture();
    const args = ["--runtime", "bun", "--no-onboard"];
    if (fault === "missing custom pin") {
      args.push("--version", "./local.tgz", "--bun-path", f.bun);
    }
    const result = f.run(args, { OMIT_PACKAGE_PIN: "1", CLI_VERSION: "2026.9.9" });
    expect(result.status, output(result)).not.toBe(0);
    expect(output(result)).toContain(
      fault === "missing custom pin" ? "Custom package lacks" : "unexpected version",
    );
    expect(readFileSync(join(f.root, "effects"), "utf8")).not.toContain("cli:gateway");
  });

  it.each([
    "duplicate key",
    "escaped value",
    "path key",
    "boolean tag",
    "trailing boolean text",
    "duplicate boolean key",
  ])("rejects ambiguous pin: %s", (fault) => {
    const f = fixture();
    let pin = JSON.stringify(f.pin);
    if (fault === "duplicate key") {
      pin = pin.replace("{", '{"tag":"other",');
    }
    if (fault === "escaped value") {
      pin = pin.replace(tag, "openclaw-" + String.raw`\u0066` + "ixture");
    }
    if (fault === "path key") {
      pin = pin.replace('"artifacts":', '"artifacts/linux-x64":');
    }
    if (fault === "boolean tag") {
      pin = pin.replace(`"tag":"${tag}"`, '"tag":true');
    }
    if (fault === "trailing boolean text") {
      pin = pin.replace('"authenticodeSigned":true', '"authenticodeSigned":truex');
    }
    if (fault === "duplicate boolean key") {
      pin = pin.replace(
        '"authenticodeSigned":true',
        '"authenticodeSigned":true,"authenticodeSigned":false',
      );
    }
    writeFileSync(join(f.root, "pin.json"), pin);
    const result = f.run(["--runtime", "bun", "--dry-run"]);
    expect(result.status, output(result)).not.toBe(0);
    expect(output(result)).toContain("Missing or invalid Bun pin");
    expect(existsSync(join(f.root, "effects"))).toBe(false);
  });

  it("refuses stock Bun and invalid macOS SQLite before package installation", () => {
    const f = fixture();
    const stock = join(f.root, "stock-bun");
    executable(stock, "#!/bin/sh\necho 1.4.3+000000000\n");
    const result = f.run(["--runtime", "bun", "--bun-path", stock, "--dry-run"]);
    expect(result.status, output(result)).not.toBe(0);
    expect(output(result)).toContain("stock Bun is unsupported");
    const sqlite = f.run(["--runtime", "bun", "--bun-path", f.bun, "--no-onboard"], {
      OSTYPE: "darwin",
      OPENCLAW_SQLITE_LIBRARY: join(f.root, "missing.dylib"),
    });
    expect(sqlite.status, output(sqlite)).not.toBe(0);
    expect(output(sqlite)).toContain("WAL-safe, extension-capable SQLite");
    expect(existsSync(join(f.root, "effects"))).toBe(false);
  });
});
