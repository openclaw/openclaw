import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { resolvePreferredOpenClawTmpDir } from "../../src/infra/tmp-openclaw-dir.js";
import { createSuiteTempRootTracker } from "../../src/test-helpers/temp-dir.js";

const repoRoot = resolve(import.meta.dirname, "../..");

type DockerSetupSandbox = Awaited<ReturnType<typeof createDockerSetupSandbox>>;

const sandboxRootTracker = createSuiteTempRootTracker({
  prefix: "openclaw-docker-setup-",
  parentDir: resolvePreferredOpenClawTmpDir(),
});

async function writeDockerStub(binDir: string, logPath: string, supportsDisplayBind = true) {
  const stub = `#!/usr/bin/env bash
set -euo pipefail
log="$DOCKER_STUB_LOG"
fail_match="\${DOCKER_STUB_FAIL_MATCH:-}"
docker_host=""
if [[ "\${1:-}" == "--host" ]]; then
  docker_host="\${2:-}"
  shift 2
fi
if [[ "\${1:-}" == "compose" && "\${2:-}" == "version" ]]; then
  exit 0
fi
if [[ "\${1:-}" == "compose" && -n "$fail_match" && "$*" == *"$fail_match"* ]]; then
  echo "$1-fail $*" >>"$log"
  exit 1
fi
if [[ "\${DOCKER_STUB_FAIL_RESTART:-}" == "1" && "$*" == *" up -d"* ]] &&
  grep -q "docker-healthcheck.js" "$log"; then
  echo "compose-restart-fail $*" >>"$log"
  echo "gateway restart failed" >&2
  exit 42
fi
if [[ "\${1:-}" == "image" && "\${2:-}" == "inspect" ]]; then
  format=""
  image="\${3:-}"
  if [[ "\${3:-}" == "-f" || "\${3:-}" == "--format" ]]; then
    format="\${4:-}"
    image="\${5:-}"
  fi
  echo "image inspect $image host=$docker_host" >>"$log"
  missing_images=",\${DOCKER_STUB_MISSING_IMAGES:-},"
  [[ "$missing_images" != *",$image,"* ]] || exit 1
  [[ -z "$format" ]] || printf '%s\n' "\${DOCKER_STUB_BROWSER_CONTRACT:-<no value>}"
  exit 0
fi
if [[ "\${1:-}" == "pull" ]]; then
  echo "pull $*" >>"$log"
  exit 0
fi
if [[ "\${1:-}" == "build" ]]; then
  echo "build DOCKER_BUILDKIT=\${DOCKER_BUILDKIT:-} $*" >>"$log"
  exit 0
fi
if [[ "\${1:-}" == "run" ]]; then
  echo "run $*" >>"$log"
  args=("$@")
  for ((i = 0; i + 3 < \${#args[@]}; i++)); do
    [[ "\${args[$i]}" == "--entrypoint" && "\${args[$((i + 1))]}" == "node" ]] || continue
    for ((j = i + 2; j + 1 < \${#args[@]}; j++)); do
      [[ "\${args[$j]}" == "-e" ]] || continue
      if [[ "\${args[$((j + 2))]:-}" == "/run/openclaw-setup-config.json" ]]; then
        args[$((j + 2))]="\${DOCKER_STUB_BIND_CONFIG:-$OPENCLAW_CONFIG_DIR/openclaw.json}"
        if [[ -n "\${DOCKER_STUB_READER_INPUT:-}" ]]; then
          cat >"$DOCKER_STUB_READER_INPUT"
          exec <"$DOCKER_STUB_READER_INPUT"
        fi
      fi
      exec "$DOCKER_STUB_NODE" -e "\${args[$((j + 1))]}" "\${args[@]:$((j + 2))}"
    done
  done
  exit 0
fi
if [[ "\${1:-}" == "compose" && "$*" == *" config --format json" ]]; then
  echo "compose dotenv" >>"$log"
  exec "$DOCKER_STUB_NODE" -e 'const fs = require("node:fs"); const {parseEnv} = require("node:util"); const token = parseEnv(fs.readFileSync(process.argv[1], "utf8")).OPENCLAW_GATEWAY_TOKEN ?? ""; process.stdout.write(JSON.stringify({services:{token:{environment:{OPENCLAW_GATEWAY_TOKEN:token}}}}));' "$3"
fi
if [[ "\${1:-}" == "compose" ]]; then
  echo "compose $*" >>"$log"
  if [[ -n "\${DOCKER_STUB_HEALTH_PROBE_STDIN_LOG:-}" &&
    "$*" == *" exec -T openclaw-gateway node dist/docker-healthcheck.js" ]]; then
    exec cat >"$DOCKER_STUB_HEALTH_PROBE_STDIN_LOG"
  fi
  if [[ "$*" == *"--user root --entrypoint sh openclaw-gateway"* && -n "\${DOCKER_STUB_REPAIR_MODE:-}" ]]; then
    "$DOCKER_STUB_NODE" -e 'require("node:fs").chmodSync(process.argv[1], parseInt(process.argv[2], 8))' "$OPENCLAW_CONFIG_DIR/openclaw.json" "$DOCKER_STUB_REPAIR_MODE"
  fi
  empty_json='{}'
  case "$*" in
    *"--input-type=module --eval"*)
      if [[ -n "\${DOCKER_STUB_AUTH_OVERLAY:-}" ]]; then cat >"$DOCKER_STUB_AUTH_OVERLAY"; fi
      printf '%s\\n' "\${DOCKER_STUB_GATEWAY_AUTH_MODE-unconfigured}"
      exit "\${DOCKER_STUB_GATEWAY_AUTH_EXIT:-0}" ;;
    *"dist/index.js onboard --help"*) printf '%s\n' "${supportsDisplayBind ? "--gateway-bind-display" : "Usage: onboard"}"; exit 0 ;;
    *"config get agents.defaults.sandbox.mode"*) printf '%s\n' "\${DOCKER_STUB_SANDBOX_MODE:-}"; exit 0 ;;
    *"config get tools.sandbox.tools --json"*) printf '%s\n' "\${DOCKER_STUB_SANDBOX_TOOLS_JSON:-$empty_json}"; exit 0 ;;
    *"config get agents --json"*) printf '%s\n' "\${DOCKER_STUB_AGENTS_JSON:-$empty_json}"; exit 0 ;;
  esac
  args=("$@")
  for ((i = 0; i + 4 < \${#args[@]}; i++)); do
    [[ "\${args[$i]}" == "--entrypoint" &&
      "\${args[$((i + 1))]}" == "node" &&
      "\${args[$((i + 2))]}" == "openclaw-gateway" &&
      "\${args[$((i + 3))]}" == "-e" ]] || continue
    exec "$DOCKER_STUB_NODE" -e "\${args[$((i + 4))]}" "\${args[@]:$((i + 5))}"
  done
  exit 0
fi
echo "unknown $*" >>"$log"
exit 0
`;

  const timeoutStub = `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == --kill-after=* ]]; then
  shift
elif [[ "\${1:-}" == "--kill-after" ]]; then
  shift 2
fi
if [[ $# -gt 0 ]]; then
  shift
fi
exec "$@"
`;

  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, "docker"), stub, { mode: 0o755 });
  await writeFile(join(binDir, "timeout"), timeoutStub, { mode: 0o755 });
  await writeFile(logPath, "");
}

async function expectMissingPath(path: string): Promise<void> {
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function createDockerSetupSandbox() {
  const rootDir = await sandboxRootTracker.make("suite");
  const scriptPath = join(rootDir, "scripts", "docker", "setup.sh");
  const binDir = join(rootDir, "bin");
  const logPath = join(rootDir, "docker-stub.log");

  await mkdir(join(rootDir, "scripts", "docker"), { recursive: true });
  await mkdir(join(rootDir, "scripts", "lib"), { recursive: true });
  await copyFile(join(repoRoot, "scripts", "docker", "setup.sh"), scriptPath);
  for (const file of [
    "docker-build.sh",
    "build-metadata.sh",
    "docker-e2e-logs.sh",
    "docker-e2e-container.sh",
    "docker-e2e-watchdog.mjs",
    "direct-run.mjs",
    "docker-e2e-resource-diagnostics.sh",
    "host-timeout.sh",
  ]) {
    await copyFile(join(repoRoot, "scripts", "lib", file), join(rootDir, "scripts", "lib", file));
  }
  await writeFile(join(rootDir, "Dockerfile"), "FROM scratch\n");
  await writeFile(
    join(rootDir, "docker-compose.yml"),
    "services:\n  openclaw-gateway:\n    image: noop\n  openclaw-cli:\n    image: noop\n",
  );
  await writeDockerStub(binDir, logPath);

  return { rootDir, scriptPath, logPath, binDir };
}

const prestartContainerEnvFlags = [
  "-e HOME=/home/node",
  "-e OPENCLAW_HOME=/home/node",
  "-e OPENCLAW_STATE_DIR=/home/node/.openclaw",
  "-e OPENCLAW_CONFIG_PATH=/home/node/.openclaw/openclaw.json",
  "-e OPENCLAW_CONFIG_DIR=/home/node/.openclaw",
  "-e OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace",
].join(" ");

const noFollowOwnershipRepair = (root: string) =>
  `/usr/bin/find -P ${root} -xdev -execdir /usr/bin/chown -h node:node {} +`;
const prestartSafePath = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const resetDockerLog = (sandbox: DockerSetupSandbox) => writeFile(sandbox.logPath, "");
const readDockerLog = (sandbox: DockerSetupSandbox) => readFile(sandbox.logPath, "utf8");
const isGatewayStartLine = (line: string) =>
  line.includes("compose") && line.includes(" up -d") && line.includes("openclaw-gateway");

function expectOfflineComposePolicy(lines: string[], options: { gatewayStarts?: boolean } = {}) {
  const composeLines = lines.filter((line) => line.startsWith("compose "));
  expect(composeLines.length).toBeGreaterThan(0);
  for (const line of composeLines) {
    if (line.includes(" run ")) {
      expect(line).toContain(" run --pull never ");
    }
  }
  const gatewayStarts = composeLines.filter(isGatewayStartLine);
  expect(gatewayStarts.length > 0).toBe(options.gatewayStarts !== false);
  for (const line of gatewayStarts) {
    expect(line).toContain(" up -d --pull never --no-build");
  }
}

async function withUnixSocket<T>(socketPath: string, run: () => Promise<T>): Promise<T> {
  const server = createServer();
  const listening = once(server, "listening");
  server.listen(socketPath);
  await listening;

  try {
    return await run();
  } finally {
    await new Promise<void>((resolveLocal) => {
      server.close(() => resolveLocal());
    });
    await rm(socketPath, { force: true });
  }
}

function runDockerSetup(
  sandbox: DockerSetupSandbox,
  overrides: Record<string, string | undefined> = {},
  args: string[] = [],
  input?: string,
) {
  return spawnSync("bash", [sandbox.scriptPath, ...args], {
    cwd: sandbox.rootDir,
    env: {
      PATH: `${sandbox.binDir}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? sandbox.rootDir,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      TMPDIR: process.env.TMPDIR,
      DOCKER_STUB_LOG: sandbox.logPath,
      DOCKER_STUB_NODE: process.execPath,
      OPENCLAW_GATEWAY_TOKEN: "test-token",
      OPENCLAW_CONFIG_DIR: join(sandbox.rootDir, "config"),
      OPENCLAW_WORKSPACE_DIR: join(sandbox.rootDir, "openclaw"),
      OPENCLAW_AUTH_PROFILE_SECRET_DIR: join(sandbox.rootDir, "auth-profile-secrets"),
      ...overrides,
    },
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

describe("scripts/docker/setup.sh", () => {
  let sandbox: DockerSetupSandbox;
  const path = (...parts: string[]) => join(sandbox.rootDir, ...parts);
  const read = (name: string) => readFile(path(name), "utf8");
  const dockerImage = (image: string) => ({ docker: { image } });
  const browserSettings = (image: string) => ({ browser: { enabled: true, image } });
  const sandboxEntry = (value: object) => ({ sandbox: value });

  const hostChecksum = process.platform === "darwin" ? "shasum" : "sha256sum";

  async function dockerOnlyHost() {
    for (const [dir, names] of [
      ["/bin", ["bash", "cat", "mkdir", "mv", "rm"]],
      ["/usr/bin", ["dirname", "grep", "mktemp", "od", "tr", hostChecksum]],
    ] as const) {
      for (const name of names) {
        await symlink(join(dir, name), join(sandbox.binDir, name));
      }
    }
    return { PATH: sandbox.binDir, HOME: sandbox.rootDir, OPENCLAW_GATEWAY_TOKEN: undefined };
  }

  async function failGatewayHealth() {
    const clockPath = path("health-clock.sh");
    await writeFile(clockPath, "sleep() { SECONDS=$((SECONDS + 180)); }\n");
    return {
      BASH_ENV: clockPath,
      DOCKER_STUB_FAIL_MATCH: " exec -T openclaw-gateway node dist/docker-healthcheck.js",
    };
  }

  async function runLoggedSetup(
    overrides: Record<string, string | undefined> = {},
    args: string[] = [],
  ) {
    await resetDockerLog(sandbox);
    const result = runDockerSetup(sandbox, overrides, args);
    const log = await readDockerLog(sandbox);
    return { result, log, lines: log.split("\n").filter(Boolean) };
  }

  async function runSandbox(overrides: Record<string, string | undefined>, offline = false) {
    const socketPath = path("docker.sock");
    return withUnixSocket(socketPath, async () => ({
      ...(await runLoggedSetup(
        {
          OPENCLAW_SANDBOX: "1",
          OPENCLAW_DOCKER_SOCKET: socketPath,
          ...overrides,
        },
        offline ? ["--offline"] : [],
      )),
      socketPath,
    }));
  }

  beforeAll(sandboxRootTracker.setup);

  beforeEach(async () => {
    sandbox = await createDockerSetupSandbox();
  });

  afterAll(sandboxRootTracker.cleanup);

  it("configures container-local state, mounts, and build defaults before startup", async () => {
    const buildCommit = "0123456789abcdef0123456789abcdef01234567";

    const result = runDockerSetup(sandbox, {
      GIT_COMMIT: buildCommit,
      OPENCLAW_INSTALL_BROWSER: "1",
      OPENCLAW_DOCKER_APT_PACKAGES: "curl wget",
      OPENCLAW_EXTRA_MOUNTS: undefined,
      OPENCLAW_HOME_VOLUME: "openclaw-home",
      OPENCLAW_SKIP_ONBOARDING: "0",
      OPENCLAW_HOME: "/mnt/c/Users/Trevor",
      OPENCLAW_STATE_DIR: "/mnt/c/Users/Trevor/.openclaw",
      OPENCLAW_CONFIG_PATH: "/mnt/c/Users/Trevor/.openclaw/openclaw.json",
    });
    expect(result.status).toBe(0);
    const envFile = await read(".env");
    const buildArgs = {
      OPENCLAW_INSTALL_BROWSER: "1",
      OPENCLAW_IMAGE_APT_PACKAGES: "curl wget",
      OPENCLAW_DOCKER_BUILD_NODE_OPTIONS: "--max-old-space-size=8192",
      OPENCLAW_DOCKER_BUILD_TSDOWN_MAX_OLD_SPACE_MB: "",
      OPENCLAW_DOCKER_BUILD_SKIP_DTS: "1",
    };
    expect(parseEnv(envFile)).toMatchObject({
      ...buildArgs,
      OPENCLAW_EXTRA_MOUNTS: "",
      OPENCLAW_HOME_VOLUME: "openclaw-home", // pragma: allowlist secret
      OPENCLAW_DISABLE_BONJOUR: "",
      OPENCLAW_SKIP_ONBOARDING: "",
      OPENCLAW_AUTH_PROFILE_SECRET_DIR: join(sandbox.rootDir, "auth-profile-secrets"),
    });
    expect(envFile).not.toContain("OPENCLAW_DOCKER_APT_PACKAGES");
    const extraCompose = await read("docker-compose.extra.yml");
    expect(extraCompose).toContain("openclaw-home:/home/node");
    expect(extraCompose).toContain(`${path("auth-profile-secrets")}:/home/node/.config/openclaw`);
    expect(extraCompose).toContain("volumes:");
    expect(extraCompose).toContain("openclaw-home:");
    const log = await readDockerLog(sandbox);
    expect(log).not.toContain("--build-arg OPENCLAW_DOCKER_APT_PACKAGES");
    for (const [key, value] of Object.entries(buildArgs)) {
      expect(log).toContain(`--build-arg ${key}=${value}`);
    }
    expect(log).toMatch(
      /--build-arg OPENCLAW_BUILD_TIMESTAMP=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/u,
    );
    expect(log).toContain(`--build-arg GIT_COMMIT=${buildCommit}`);
    const lines = log.split("\n");
    const gatewayStartIdx = lines.findIndex(isGatewayStartLine);
    expect(gatewayStartIdx).toBeGreaterThanOrEqual(0);
    const prestartLines = lines.slice(0, gatewayStartIdx);
    expect(
      prestartLines.filter((line) => /\bcompose\b.*\brun\b.*\bopenclaw-cli\b/.test(line)),
    ).toEqual([]);
    const configLines = prestartLines.filter((line) => line.includes(" dist/index.js config "));
    expect(configLines.length).toBeGreaterThan(0);
    for (const line of configLines) {
      expect(line).toContain(prestartContainerEnvFlags);
      expect(line).not.toContain("/mnt/c");
      expect(line).not.toContain("--gateway-bind-display");
    }
    expect(log).toContain(
      `run --rm --no-deps ${prestartContainerEnvFlags} --entrypoint node openclaw-gateway dist/index.js onboard --mode local --no-install-daemon --gateway-auth token --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN --skip-health --skip-ui --suppress-gateway-token-output --gateway-bind-display lan`,
    );
    expect(log).toContain(
      `run --rm --no-deps ${prestartContainerEnvFlags} --entrypoint node openclaw-gateway dist/index.js config set --batch-json [{"path":"gateway.mode","value":"local"},{"path":"gateway.bind","value":"lan"}]`,
    );
    expect(result.stdout).toContain(
      `exec openclaw-gateway sh -lc 'node dist/index.js gateway health --token "$OPENCLAW_GATEWAY_TOKEN"'`,
    );
    expect(result.stdout).toContain("run --rm openclaw-cli channels login --channel whatsapp\n");
    expect(result.stdout).not.toContain("node dist/index.js health --token");
    expect(result.stdout).not.toContain("test-token");
    expect(result.stdout).not.toContain("#token=");
  });

  it.each([true, false])(
    "limits the display argument to supporting images (supported=%s)",
    async (supported) => {
      await writeDockerStub(sandbox.binDir, sandbox.logPath, supported);
      const { result, lines } = await runLoggedSetup({
        OPENCLAW_GATEWAY_BIND: "loopback",
      });
      expect(result.status).toBe(0);
      const onboard = lines.find((line) => line.includes("dist/index.js onboard --mode"));
      expect(onboard).toBeDefined();
      if (supported) {
        expect(onboard).toContain("--gateway-bind-display loopback");
      } else {
        expect(onboard).not.toContain("--gateway-bind-display");
      }
    },
  );

  it("allows ordinary spaces in host persistence paths and quotes generated mounts", async () => {
    await resetDockerLog(sandbox);
    const mounts = {
      OPENCLAW_CONFIG_DIR: [path("config with spaces"), "/home/node/.openclaw"],
      OPENCLAW_WORKSPACE_DIR: [path("workspace with spaces"), "/home/node/.openclaw/workspace"],
      OPENCLAW_AUTH_PROFILE_SECRET_DIR: [
        path("auth secrets with spaces"),
        "/home/node/.config/openclaw",
      ],
      OPENCLAW_HOME_VOLUME: [path("home volume with spaces"), "/home/node"],
    };
    const overrides = Object.fromEntries(
      Object.entries(mounts).map(([key, [source]]) => [key, source]),
    );
    const result = runDockerSetup(sandbox, {
      ...overrides,
      OPENCLAW_EXTRA_MOUNTS: `${path("extra data")}:/mnt/extra data:ro`,
    });
    expect(result.status).toBe(0);
    expect((await stat(path("config with spaces/identity"))).isDirectory()).toBe(true);
    expect(parseEnv(await read(".env"))).toMatchObject(overrides);
    const extraCompose = await read("docker-compose.extra.yml");
    for (const [source, target] of Object.values(mounts)) {
      expect(extraCompose).toContain(`"${source}:${target}"`);
    }
    expect(extraCompose).toContain(`"${path("extra data")}:/mnt/extra data:ro"`);
  });

  it.each([
    { OPENCLAW_DISABLE_BONJOUR: "0" },
    { OPENCLAW_TZ: "Asia/Shanghai" },
    {
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/protobuf",
    },
  ])("persists Docker environment overrides %j", async (overrides) => {
    const result = runDockerSetup(sandbox, overrides);
    expect(result.status).toBe(0);
    const envFile = await read(".env");
    for (const [key, value] of Object.entries(overrides)) {
      expect(parseEnv(envFile)[key]).toBe(value);
    }
  });

  it.each(["curl wget httpie", ""])("prefers explicit apt packages %j", async (packages) => {
    const { result, log } = await runLoggedSetup({
      OPENCLAW_IMAGE_APT_PACKAGES: packages,
      OPENCLAW_DOCKER_APT_PACKAGES: "curl wget",
    });
    expect(result.status).toBe(0);
    const envFile = await read(".env");
    expect(parseEnv(envFile).OPENCLAW_IMAGE_APT_PACKAGES).toBe(packages);
    expect(envFile).not.toContain("OPENCLAW_DOCKER_APT_PACKAGES");
    expect(log).toContain(`--build-arg OPENCLAW_IMAGE_APT_PACKAGES=${packages}`);
    expect(log).not.toMatch(/--build-arg OPENCLAW_IMAGE_APT_PACKAGES=curl wget(?! httpie)/);
  });

  it.each([false, true])("requires preloaded images offline (missing=%s)", async (missing) => {
    const image = `ghcr.io/openclaw/openclaw:${missing ? "offline" : "latest"}`;
    const { result, log, lines } = await runLoggedSetup(
      {
        OPENCLAW_IMAGE: image,
        OPENCLAW_SKIP_ONBOARDING: missing ? undefined : "1",
        DOCKER_STUB_MISSING_IMAGES: missing ? image : undefined,
      },
      ["--offline"],
    );
    expect(log).toContain(`image inspect ${image}`);
    expect(log).not.toMatch(/^build /m);
    expect(log).not.toMatch(/^pull /m);
    if (missing) {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`Offline Docker setup requires preloaded image ${image}`);
      expect(log).not.toContain("up -d openclaw-gateway");
    } else {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`Using preloaded Docker image: ${image}`);
      expect(log).toContain(
        'config set --batch-json [{"path":"gateway.mode","value":"local"},{"path":"gateway.bind","value":"lan"}',
      );
      expect(log).not.toContain("onboard");
      expect(parseEnv(await read(".env"))).toMatchObject({ OPENCLAW_SKIP_ONBOARDING: "1" });
      expectOfflineComposePolicy(lines);
    }
  });

  it.each(["missing", "incompatible-browser"])(
    "rejects %s sandbox images offline",
    async (failure) => {
      const defaultImage = "registry.example/openclaw-sandbox:approved";
      const agentImage = " registry.example/openclaw-sandbox:agent ";
      const browserImage = "registry.example/openclaw-sandbox-browser:stale";
      const missing = failure === "missing";
      const { result, log, lines, socketPath } = await runSandbox(
        {
          OPENCLAW_SKIP_ONBOARDING: "1",
          DOCKER_STUB_AGENTS_JSON: JSON.stringify(
            missing
              ? {
                  defaults: sandboxEntry(dockerImage(defaultImage)),
                  entries: { custom: sandboxEntry(dockerImage(agentImage)) },
                }
              : { defaults: sandboxEntry(browserSettings(browserImage)) },
          ),
          ...(missing
            ? { DOCKER_STUB_MISSING_IMAGES: agentImage }
            : {
                DOCKER_STUB_SANDBOX_TOOLS_JSON: JSON.stringify({ alsoAllow: ["browser"] }),
                DOCKER_STUB_BROWSER_CONTRACT: "old-contract",
              }),
        },
        true,
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        "Offline sandbox prerequisites are incomplete; sandbox configuration was not changed",
      );
      expect(log).not.toMatch(/config set agents\.defaults\.sandbox\./);
      expectOfflineComposePolicy(lines, { gatewayStarts: false });
      if (missing) {
        expect(result.stderr).toContain(agentImage);
        expect(log).not.toContain(`image inspect ${defaultImage}`);
        expect(log).toContain(`image inspect ${agentImage} host=unix://${socketPath}`);
        expect(log).not.toContain("image inspect openclaw-sandbox:trixie-slim");
        expect(log).not.toMatch(/^build /m);
        expect(log).not.toMatch(/^pull /m);
      } else {
        expect(result.stderr).toContain(
          `${browserImage} (browser contract=old-contract, expected=2026-05-12-cdp-relay-auth)`,
        );
        expect(log).toContain(`image inspect ${browserImage} host=unix://${socketPath}`);
      }
    },
  );

  it("offline sandbox validates only effective Docker and browser images", async () => {
    const defaultImage = "example.test/sandbox:default";
    const browserImage = "example.test/browser:default";
    const ignoredImages = [
      "example.test/sandbox:ssh",
      "example.test/sandbox:shared",
      "example.test/browser:shared",
      "example.test/sandbox:off",
      "example.test/browser:denied",
    ] as const;
    const { result, log, lines, socketPath } = await runSandbox(
      {
        OPENCLAW_SKIP_ONBOARDING: "1",
        DOCKER_STUB_AGENTS_JSON: JSON.stringify({
          defaults: sandboxEntry({
            backend: "Docker",
            ...dockerImage(defaultImage),
            ...browserSettings(browserImage),
          }),
          entries: {
            ssh: sandboxEntry({ backend: "ssh", ...dockerImage(ignoredImages[0]) }),
            shared: sandboxEntry({
              scope: "shared",
              ...dockerImage(ignoredImages[1]),
              browser: { image: ignoredImages[2] },
            }),
            off: sandboxEntry({ mode: "off", ...dockerImage(ignoredImages[3]) }),
            "browser-denied": {
              ...sandboxEntry(browserSettings(ignoredImages[4])),
              tools: { sandbox: { tools: { deny: ["browser"] } } },
            },
          },
        }),
        DOCKER_STUB_SANDBOX_TOOLS_JSON: JSON.stringify({ alsoAllow: ["group:ui"] }),
        DOCKER_STUB_BROWSER_CONTRACT: "2026-05-12-cdp-relay-auth",
        DOCKER_STUB_MISSING_IMAGES: ignoredImages.join(","),
      },
      true,
    );

    expect(result.status, result.stderr).toBe(0);
    for (const image of [defaultImage, browserImage]) {
      expect(result.stdout).toContain(`  - ${image}`);
      expect(log).toContain(`image inspect ${image} host=unix://${socketPath}`);
    }
    for (const image of ignoredImages) {
      expect(log).not.toContain(`image inspect ${image}`);
    }
    expect(log).toContain("config set agents.defaults.sandbox.mode non-main");
    expectOfflineComposePolicy(lines);
  });

  it("precreates writable state and separate secret directories without traversing workspace data", async () => {
    const configDir = path("config-agent-dirs");
    const workspaceDir = join(configDir, "workspace");
    const secretDir = path("auth-profile-secret-key");
    const stateFiles = [
      "identity/owned.txt",
      "agents/workspace/owned.txt",
      "workspace-archive/owned.txt",
    ];
    const workspaceFile = "workspace/project/user.txt";
    for (const relative of [...stateFiles, workspaceFile]) {
      const filePath = join(configDir, relative);
      await mkdir(join(filePath, ".."), { recursive: true });
      await writeFile(filePath, "fixture");
    }
    expect((await stat(workspaceDir)).dev).toBe((await stat(configDir)).dev);

    const result = runDockerSetup(sandbox, {
      OPENCLAW_CONFIG_DIR: configDir,
      OPENCLAW_WORKSPACE_DIR: workspaceDir,
      OPENCLAW_AUTH_PROFILE_SECRET_DIR: secretDir,
    });

    expect(result.status).toBe(0);
    expect((await stat(secretDir)).isDirectory()).toBe(true);
    expect(secretDir.startsWith(`${configDir}/`)).toBe(false);
    for (const name of ["agent", "sessions"]) {
      expect((await stat(join(configDir, "agents/main", name))).isDirectory()).toBe(true);
    }
    const log = await readDockerLog(sandbox);
    const stateRepair = log.match(/\/usr\/bin\/find -P \/home\/node\/\.openclaw [^;]+/u)?.[0];
    if (!stateRepair) {
      throw new Error("Missing generated state ownership repair");
    }
    expect(log).toContain(
      `--user root --entrypoint sh openclaw-gateway -c ${prestartSafePath}; export PATH`,
    );
    expect(log.indexOf(stateRepair)).toBeLessThan(log.indexOf("onboard"));
    expect(log).toContain("/usr/bin/chown -h node:node /home/node/.config");
    expect(log).toContain(noFollowOwnershipRepair("/home/node/.config/openclaw"));
    expect(log).toContain("[ ! -L /home/node/.openclaw/workspace/.openclaw ]");
    expect(log).toContain(noFollowOwnershipRepair("/home/node/.openclaw/workspace/.openclaw"));
    expect(stateRepair).toContain("-execdir /usr/bin/chown -h node:node {} +");

    const selection = stateRepair
      .replaceAll("/home/node/.openclaw", '"$repair_root"')
      .replace(/-execdir \/usr\/bin\/chown -h node:node \{\} \+$/u, "-print");
    expect(selection).not.toContain("chown");
    const traversal = spawnSync(
      "bash",
      ["-c", 'repair_root="$(cd "$1" && pwd)"; ' + selection, "ownership-repair", configDir],
      { encoding: "utf8" },
    );
    expect(traversal.status, traversal.stderr).toBe(0);
    const selected = traversal.stdout.trim().split(/\r?\n/u);
    const selectedRoot = selected[0];
    expect(selectedRoot).toMatch(/\/config-agent-dirs$/u);
    for (const relative of stateFiles) {
      expect(selected).toContain(`${selectedRoot}/${relative}`);
    }
    expect(selected).toContain(`${selectedRoot}/workspace`);
    expect(selected).not.toContain(`${selectedRoot}/${workspaceFile}`);
  });

  it.each(["config", "dotenv"])("reuses the %s token", async (source) => {
    const configDir = path(`config-${source}`);
    await mkdir(configDir, { recursive: true });
    if (source === "dotenv") {
      await writeFile(
        path(".env"),
        [
          "OPENCLAW_GATEWAY_TOKEN=",
          "OPENCLAW_GATEWAY_TOKEN=first-token",
          "OPENCLAW_GATEWAY_TOKEN=last=token=value\r", // pragma: allowlist secret
        ].join("\n"),
      );
    } else {
      await writeFile(
        join(configDir, "openclaw.json"),
        JSON.stringify({ gateway: { auth: { mode: "token", token: "config-token-123" } } }),
      );
    }
    const result = runDockerSetup(sandbox, {
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_CONFIG_DIR: configDir,
      OPENCLAW_WORKSPACE_DIR: path(`workspace-${source}`),
    });
    const envFile = await read(".env");
    expect(result.status).toBe(0);
    if (source === "config") {
      expect(envFile).toContain("OPENCLAW_GATEWAY_TOKEN=config-token-123"); // pragma: allowlist secret
    } else {
      expect(envFile).toContain("OPENCLAW_GATEWAY_TOKEN=last=token=value"); // pragma: allowlist secret
      expect(envFile).not.toContain("OPENCLAW_GATEWAY_TOKEN=first-token");
      expect(envFile).not.toContain("\r");
      expect(result.stderr).toBe("");
    }
  });

  it.each([
    { offline: true, hostReader: "missing" },
    { offline: false, hostReader: "failing" },
  ])(
    "reuses config before dotenv with a $hostReader host reader",
    async ({ offline, hostReader }) => {
      const host = await dockerOnlyHost();
      if (hostReader === "failing") {
        await symlink("/usr/bin/false", path("bin", "node"));
      }
      const image = "example.test/openclaw:fixture";
      const token = "config=NaN=-Infinity";
      await mkdir(path("config"));
      const gateway = JSON.stringify({ auth: { token: `\t${token}\u0085` } });
      await writeFile(
        path("config", "openclaw.json"),
        `{"numbers":[NaN,Infinity,-Infinity],"gateway":${gateway}}`,
      );
      await writeFile(path(".env"), "OPENCLAW_GATEWAY_TOKEN=saved-fixture\n");

      const { result, log, lines } = await runLoggedSetup(
        { ...host, OPENCLAW_IMAGE: image, DOCKER_STUB_READER_INPUT: path("reader-input") },
        offline ? ["--offline"] : [],
      );
      expect(result.status, result.stderr).toBe(0);
      expect(parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN === token).toBe(true);
      expect(`${result.stdout}${result.stderr}${log}`.includes(token)).toBe(false);
      const preparing = (line: string) => line.startsWith(offline ? "image inspect " : "pull ");
      expect(lines.filter(preparing)).toHaveLength(1);
      const reader = lines.findIndex((line) => line.includes(`--entrypoint node ${image}`));
      expect(reader).toBeGreaterThan(lines.findIndex(preparing));
      expect(reader).toBeGreaterThan(
        lines.findIndex((line) => line.includes("--user root --entrypoint sh")),
      );
      expect(lines[reader]).toContain("--rm -i --pull never --network none --log-driver none");
      expect(lines[reader]).toContain("dst=/run/openclaw-setup-config.json,readonly");
      expect(/^[a-f0-9]{64}$/u.test(await read("reader-input"))).toBe(true);
      if (offline) {
        expect(log).not.toMatch(/^(pull|build) /m);
      }
    },
  );

  it("reuses a readable JSON5 token before the saved token on upgrade", async () => {
    const token = "json5-fixture-token";
    await mkdir(path("config"));
    await writeFile(path("config", "openclaw.json"), `{gateway:{auth:{token:'${token}',},},}`);
    await writeFile(path(".env"), "OPENCLAW_GATEWAY_TOKEN=older-fixture\n");
    const { result, log } = await runLoggedSetup(
      {
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_SKIP_ONBOARDING: "1",
        // The Docker stub executes the image reader from the temporary setup directory.
        NODE_PATH: join(repoRoot, "node_modules"),
      },
      ["--offline"],
    );
    expect(result.status, result.stderr).toBe(0);
    expect(parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN === token).toBe(true);
    expect(log).toContain("dst=/run/openclaw-setup-config.json,readonly");
    expect(`${result.stdout}${result.stderr}${log}`.includes(token)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "repairs mounts before using a saved token when the host still cannot read the config",
    async () => {
      const host = await dockerOnlyHost();
      await mkdir(path("config"));
      await writeFile(path("config", "openclaw.json"), "{}", { mode: 0 });
      const missing = await runLoggedSetup(host, ["--offline"]);
      expect(missing.result.status).not.toBe(0);
      expect(missing.result.stderr).toContain("no saved gateway token");
      expect(missing.log).toContain("image inspect");
      expect(missing.log).toContain("--user root --entrypoint sh");
      await expectMissingPath(path(".env"));

      await writeFile(path(".env"), "OPENCLAW_GATEWAY_TOKEN=saved-fixture\n");
      const rerun = await runLoggedSetup(host, ["--offline"]);
      expect(rerun.result.status, rerun.result.stderr).toBe(0);
      expect(parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN).toBe("saved-fixture");
      expect(rerun.result.stdout).toContain("Loaded saved gateway token from");
      expect(rerun.log).not.toContain("/run/openclaw-setup-config.json");
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["password", "0", true, "lan"],
    ["unconfigured", "0", true, "lan"],
    ["none", "0", true, "loopback"],
    ["none", "0", false, "lan"],
    ["token", "0", false, "lan"],
    ["", "0", false, "lan"],
    ["password", "1", false, "lan"],
  ] as const)(
    "checks mounted auth mode %j (exit %s, starts %s, bind %s) on upgrade",
    async (mode, exit, starts, bind) => {
      const host = await dockerOnlyHost();
      await mkdir(path("config"));
      await writeFile(path("config", "openclaw.json"), "{}", { mode: 0 });
      const initial = "EXISTING_FIXTURE_SETTING=1\n";
      await writeFile(path(".env"), initial);
      const oldOverlay = "services: {}\n";
      await writeFile(path("docker-compose.extra.yml"), oldOverlay);
      const setupEnv = {
        ...host,
        OPENCLAW_SKIP_ONBOARDING: "1",
        OPENCLAW_HOME_VOLUME: "upgraded-home",
        OPENCLAW_GATEWAY_BIND: bind,
        DOCKER_STUB_AUTH_OVERLAY: path("probe.yml"),
        DOCKER_STUB_GATEWAY_AUTH_MODE: mode,
        DOCKER_STUB_GATEWAY_AUTH_EXIT: exit,
      };
      const { result, log, lines } = await runLoggedSetup(setupEnv, ["--offline"]);
      const isProbe = (line: string) => line.includes("--input-type=module --eval");
      const isRepair = (line: string) =>
        line.includes("--user root --entrypoint sh openclaw-gateway");
      const probes = lines.filter(isProbe);
      expect(lines.filter(isRepair)).toHaveLength(1);
      expect(probes).toHaveLength(1);
      expect(lines.findIndex(isRepair)).toBeLessThan(lines.findIndex(isProbe));
      expect(probes[0]).toContain("--entrypoint node openclaw-gateway");
      expect(probes[0]).toContain("-f - run");
      const proposedOverlay = await read("probe.yml");
      expect(proposedOverlay).toContain("upgraded-home:/home/node");
      expect(probes[0]).not.toContain("--user");
      expect(log).toContain("readConfigFileSnapshot({ observe: false })");
      expect(log).not.toContain("/run/openclaw-setup-config.json");
      expect(log).not.toContain("dist/index.js onboard");
      expect(lines.some(isGatewayStartLine)).toBe(starts);
      if (starts) {
        expect(result.status, result.stderr).toBe(0);
        const token = parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN;
        if (mode === "unconfigured" || mode === "none") {
          expect(/^[a-f0-9]{64}$/u.test(token ?? "")).toBe(true);
        } else {
          expect(token).toBe("");
          expect(result.stdout).toContain("Using password authentication");
          expect(result.stdout).not.toContain("gateway health --token");
        }
        expect(proposedOverlay).toContain("driver: none");
        expect(await read("docker-compose.extra.yml")).not.toContain("logging:");
        expect(await read("docker-compose.extra.yml")).toContain("upgraded-home:/home/node");
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("Cannot confirm authentication");
        expect(await read(".env")).toBe(initial);
        expect(await read("docker-compose.extra.yml")).toBe(oldOverlay);
        // The real ownership repair can make this same file readable on the next invocation.
        await chmod(path("config", "openclaw.json"), 0o600);
        const retry = await runLoggedSetup(setupEnv, ["--offline"]);
        expect(retry.result.status).not.toBe(0);
        expect(retry.result.stderr).toContain("Cannot confirm authentication");
        expect(await read(".env")).toBe(initial);
        expect(await read("docker-compose.extra.yml")).toBe(oldOverlay);
      }
    },
  );

  it.each(["", "1"])(
    "uses a mounted literal token after permission repair (skip=%j)",
    async (skip) => {
      await mkdir(path("config"));
      await writeFile(path("config", "openclaw.json"), "{}");
      const { result, log } = await runLoggedSetup(
        {
          OPENCLAW_GATEWAY_TOKEN: undefined,
          OPENCLAW_SKIP_ONBOARDING: skip,
          DOCKER_STUB_GATEWAY_AUTH_MODE: "token\nmounted-fixture",
        },
        ["--offline"],
      );
      expect(result.status, result.stderr).toBe(0);
      if (skip) {
        expect(parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN).toBe("mounted-fixture");
      } else {
        expect(log).toContain("dist/index.js onboard --mode");
      }
      expect(log.indexOf("--user root --entrypoint sh")).toBeLessThan(
        log.indexOf("--entrypoint node"),
      );
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["", "1"])(
    "retains admitted file bytes when permission repair removes host read access (skip=%j)",
    async (skip) => {
      const host = await dockerOnlyHost();
      await mkdir(path("config"));
      const bytes = JSON.stringify({ gateway: { auth: { token: "retained-fixture" } } });
      await writeFile(path("config", "openclaw.json"), bytes);
      await writeFile(path("mounted-copy.json"), bytes);
      const { result, log } = await runLoggedSetup(
        {
          ...host,
          OPENCLAW_SKIP_ONBOARDING: skip,
          DOCKER_STUB_REPAIR_MODE: "000",
          DOCKER_STUB_BIND_CONFIG: path("mounted-copy.json"),
        },
        ["--offline"],
      );
      expect(result.status, result.stderr).toBe(0);
      expect((await stat(path("config", "openclaw.json"))).mode & 0o777).toBe(0);
      expect(parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN).toBe("retained-fixture");
      expect(log.includes("dist/index.js onboard --mode")).toBe(!skip);
    },
  );

  it.each(["different bind", "unavailable checksum"])("preserves dotenv on %s", async (reason) => {
    const host = {
      ...(await dockerOnlyHost()),
      DOCKER_STUB_BIND_CONFIG: path("other-config.json"),
    };
    await writeFile(
      path("other-config.json"),
      JSON.stringify({ gateway: { auth: { token: "other-fixture" } } }),
    );
    if (reason === "unavailable checksum") {
      await rm(path("bin", hostChecksum));
    }
    await mkdir(path("config"));
    await writeFile(
      path("config", "openclaw.json"),
      JSON.stringify({ gateway: { auth: { token: "config-fixture" } } }),
    );
    const explicit = runDockerSetup(
      sandbox,
      { ...host, OPENCLAW_GATEWAY_TOKEN: "explicit-fixture" },
      ["--offline"],
    );
    expect(explicit.status, explicit.stderr).toBe(0);
    const saved = await read(".env");
    expect(parseEnv(saved).OPENCLAW_GATEWAY_TOKEN).toBe("explicit-fixture");
    const refused = await runLoggedSetup(host, ["--offline"]);
    expect(refused.result.status).not.toBe(0);
    expect(refused.result.stderr).toContain(
      reason === "unavailable checksum"
        ? "Could not verify the existing gateway config"
        : "Could not read the existing gateway config",
    );
    expect((await read(".env")) === saved).toBe(true);
    expect(refused.lines.some(isGatewayStartLine)).toBe(false);
  });

  it("reuses a generated token after a malformed config on a Docker-only host", async () => {
    const host = await dockerOnlyHost();
    const first = runDockerSetup(sandbox, host, ["--offline"]);
    expect(first.status, first.stderr).toBe(0);
    const token = parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN;
    expect(typeof token === "string" && /^[a-f0-9]{64}$/u.test(token)).toBe(true);
    await writeFile(path("config", "openclaw.json"), "{");
    const rerun = runDockerSetup(sandbox, host, ["--offline"]);
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(parseEnv(await read(".env")).OPENCLAW_GATEWAY_TOKEN === token).toBe(true);
  });

  it.each([
    { provider: "od", bytes: 31, code: 0 },
    { provider: "od", bytes: 32, code: 1 },
    { provider: "openssl", bytes: 32, code: 1 },
  ])("refuses $provider with $bytes bytes, exit $code", async ({ provider, bytes, code }) => {
    const host = await dockerOnlyHost();
    const executable = path("bin", provider);
    await rm(executable, { force: true });
    await writeFile(executable, `#!/bin/sh\nprintf %s ${"ab".repeat(bytes)}\nexit ${code}\n`, {
      mode: 0o755,
    });
    const { result, lines } = await runLoggedSetup({ ...host, OPENCLAW_HOME_VOLUME: "fixture" }, [
      "--offline",
    ]);
    expect(result.status).not.toBe(0);
    await expectMissingPath(path(".env"));
    await expectMissingPath(path("docker-compose.extra.yml"));
    expect(lines.some(isGatewayStartLine)).toBe(false);
  });

  it("preserves an existing sandbox on upgrade unless explicitly disabled", async () => {
    const socketPath = path("existing-docker.sock");
    const overlay = "docker-compose.sandbox.yml";
    const existingOverlay = `services:\n  openclaw-gateway:\n    volumes:\n      - "${socketPath}:/var/run/docker.sock"\n    group_add:\n      - "1234"\n`;
    await writeFile(
      path(".env"),
      `OPENCLAW_SANDBOX=1\nOPENCLAW_DOCKER_SOCKET=${socketPath}\nOPENCLAW_CONFIG_DIR=${path("config")}\n`,
    );
    await writeFile(path(overlay), existingOverlay);
    await mkdir(path("scripts/docker/sandbox"), { recursive: true });
    await writeFile(path("scripts/docker/sandbox/Dockerfile"), "FROM scratch\n");

    await withUnixSocket(socketPath, async () => {
      const interrupted = await runLoggedSetup({
        OPENCLAW_SKIP_ONBOARDING: "1",
        DOCKER_STUB_SANDBOX_MODE: "off",
      });
      expect(interrupted.result.status).not.toBe(0);
      expect(interrupted.result.stderr).toContain("has no enabled sandbox configuration");
      expect(interrupted.lines.filter(isGatewayStartLine)).toEqual([]);
      expect(await read(overlay)).toBe(existingOverlay);

      const upgrade = await runLoggedSetup({
        OPENCLAW_SKIP_ONBOARDING: "1",
        DOCKER_STUB_SANDBOX_MODE: "all",
      });
      expect(upgrade.result.status, upgrade.result.stderr).toBe(0);
      expect(upgrade.lines.filter(isGatewayStartLine)).toEqual([
        `compose compose -f ${path("docker-compose.yml")} -f ${path(overlay)} up -d openclaw-gateway`,
      ]);
      expect(upgrade.log).toContain("--build-arg OPENCLAW_INSTALL_DOCKER_CLI=1");
      expect(upgrade.log).toContain("-t openclaw-sandbox:trixie-slim");
      expect(upgrade.log).not.toContain("config set agents.defaults.sandbox.");
      expect(await read(overlay)).toBe(existingOverlay);
      expect(parseEnv(await read(".env"))).toMatchObject({
        OPENCLAW_SANDBOX: "1",
        OPENCLAW_DOCKER_SOCKET: socketPath,
      });
    });

    const unavailable = await runLoggedSetup({ OPENCLAW_SKIP_ONBOARDING: "1" });
    expect(unavailable.result.status).not.toBe(0);
    expect(unavailable.result.stderr).toContain("Existing sandbox Docker socket not found");
    expect(unavailable.lines.filter(isGatewayStartLine)).toEqual([]);
    expect(unavailable.log).not.toContain("config set agents.defaults.sandbox.mode off");
    expect(await read(overlay)).toBe(existingOverlay);

    const disabled = await runLoggedSetup({ OPENCLAW_SANDBOX: "0" });
    expect(disabled.result.status, disabled.result.stderr).toBe(0);
    expect(disabled.log).toContain("config set agents.defaults.sandbox.mode off");
    expect(disabled.log).not.toContain(overlay);
    expect(disabled.log).not.toContain("--build-arg OPENCLAW_INSTALL_DOCKER_CLI=1");
    expect(parseEnv(await read(".env")).OPENCLAW_SANDBOX).toBe("");
    await expectMissingPath(path(overlay));
  });

  it.each(["healthy", "unhealthy"])("continues setup after a %s health wait", async (health) => {
    const overrides = health === "unhealthy" ? await failGatewayHealth() : {};
    const { result, lines } = await runLoggedSetup(overrides);
    expect(result.status).toBe(0);
    const gatewayStart = lines.findIndex(isGatewayStartLine);
    const healthWait = lines.findIndex((line) =>
      line.includes(" exec -T openclaw-gateway node dist/docker-healthcheck.js"),
    );
    const firstRuntimeWrite = lines.findIndex((line) =>
      /\brun\b.*\bopenclaw-cli config set\b/u.test(line),
    );
    expect(gatewayStart).toBeGreaterThanOrEqual(0);
    expect(healthWait).toBeGreaterThan(gatewayStart);
    expect(firstRuntimeWrite).toBeGreaterThan(healthWait);
    const composeHint = `docker compose -f ${path("docker-compose.yml")}`;
    expect(result.stdout).toContain(
      [
        "Access from tailnet devices via the host's tailnet IP.",
        `Config: ${path("config")}`,
        `Workspace: ${path("openclaw")}`,
        "Token: stored in Docker environment/config (not printed).",
        "",
        "Commands:",
        `  ${composeHint} logs -f openclaw-gateway`,
        `  ${composeHint} exec openclaw-gateway sh -lc 'node dist/index.js gateway health --token "$OPENCLAW_GATEWAY_TOKEN"'`,
      ].join("\n"),
    );
    if (health === "unhealthy") {
      expect(result.stdout).not.toContain("Gateway running");
      expect(result.stderr).toContain("Gateway did not report healthy within 180s");
      expect(result.stderr.match(/WARNING: Gateway did not report healthy/gu)).toHaveLength(1);
      expect(result.stderr.trimEnd()).toMatch(/logs openclaw-gateway$/u);
    } else {
      expect(result.stdout).toContain("Gateway running with host port mapping.");
      expect(result.stderr).not.toContain("Gateway did not report healthy");
    }
  });

  it("reports failed health before a later sandbox restart fails", async () => {
    const { result } = await runSandbox({
      ...(await failGatewayHealth()),
      DOCKER_STUB_FAIL_RESTART: "1",
    });

    expect(result.status).toBe(42);
    expect(result.stderr.match(/WARNING: Gateway did not report healthy/gu)).toHaveLength(1);
    const warning = result.stderr.indexOf("WARNING: Gateway did not report healthy");
    const logs = result.stderr.indexOf("logs openclaw-gateway");
    const restartFailure = result.stderr.indexOf("gateway restart failed");
    expect(logs).toBeGreaterThan(warning);
    expect(restartFailure).toBeGreaterThan(logs);
  });

  it("does not pass setup stdin to the Gateway health probe", async () => {
    const probeStdinLog = "health-probe-stdin.log";
    const result = runDockerSetup(
      sandbox,
      {
        DOCKER_STUB_HEALTH_PROBE_STDIN_LOG: path(probeStdinLog),
        OPENCLAW_SKIP_ONBOARDING: "1",
      },
      ["--offline"],
      "probe-stdin-sentinel\n",
    );

    expect(result.status, result.stderr).toBe(0);
    expect(await read(probeStdinLog), "Gateway health probe read setup stdin").toBe("");
  });

  it("resets stale sandbox mode and overlay when sandbox is not active", async () => {
    await mkdir(path("scripts/docker/sandbox"), { recursive: true });
    await writeFile(path("scripts/docker/sandbox/Dockerfile"), "FROM scratch\n");
    await writeFile(
      path("docker-compose.sandbox.yml"),
      "services:\n  openclaw-gateway:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n",
    );
    const { result, log } = await runSandbox({
      DOCKER_STUB_FAIL_MATCH: "--entrypoint docker openclaw-gateway --version",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Sandbox requires Docker CLI");
    expect(log).toContain("config set agents.defaults.sandbox.mode off");
    await expectMissingPath(path("docker-compose.sandbox.yml"));
  });

  it("keeps offline policy when sandbox config writes fail and the gateway rolls back", async () => {
    const { result, log, lines, socketPath } = await runSandbox(
      { DOCKER_STUB_FAIL_MATCH: "config set agents.defaults.sandbox.scope" },
      true,
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Failed to set agents.defaults.sandbox.scope");
    expect(result.stderr).toContain("Skipping gateway restart to avoid exposing Docker socket");
    expect(lines.filter(isGatewayStartLine)).toHaveLength(2);
    expect(log).toContain(
      "run --pull never --rm --no-deps openclaw-cli config set agents.defaults.sandbox.mode non-main",
    );
    expect(log).toContain("config set agents.defaults.sandbox.mode off");
    const forceRecreateLine = lines.find((line) =>
      line.includes("--force-recreate openclaw-gateway"),
    );
    expect(forceRecreateLine).toBe(
      `compose compose -f ${path("docker-compose.yml")} up -d --pull never --no-build --force-recreate openclaw-gateway`,
    );
    expect(forceRecreateLine).not.toContain("docker-compose.sandbox.yml");
    expect(log).toContain(`image inspect openclaw-sandbox:trixie-slim host=unix://${socketPath}`);
    expectOfflineComposePolicy(lines);
    await expectMissingPath(path("docker-compose.sandbox.yml"));
  });

  it.each([
    [
      "OPENCLAW_EXTRA_MOUNTS",
      "/tmp:/tmp\n  evil-service:\n    image: alpine",
      "OPENCLAW_EXTRA_MOUNTS cannot contain control characters",
    ],
    ["OPENCLAW_EXTRA_MOUNTS", "bad mount spec", "Invalid mount format"],
    ["OPENCLAW_HOME_VOLUME", "bad name", "OPENCLAW_HOME_VOLUME must match"],
    ["OPENCLAW_TZ", "Nope/Bad", "OPENCLAW_TZ must be supported by openclaw:local"],
  ])("rejects invalid %s=%j", (key, value, diagnostic) => {
    const result = runDockerSetup(sandbox, { [key]: value });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(diagnostic);
  });

  it("keeps the Compose services aligned with container networking and durable state", async () => {
    const compose = await readFile(join(repoRoot, "docker-compose.yml"), "utf8");
    const { services } = parse(compose) as {
      services: Record<
        "openclaw-gateway" | "openclaw-cli",
        {
          environment: Record<string, string>;
          command: string[];
          ports: string[];
          volumes: string[];
        }
      >;
    };
    const gateway = services["openclaw-gateway"];
    expect(services["openclaw-cli"]).toMatchObject({
      network_mode: "service:openclaw-gateway",
      pid: "service:openclaw-gateway",
      depends_on: ["openclaw-gateway"],
    });
    expect(services["openclaw-cli"]).not.toHaveProperty("init");
    const listenerPort = gateway.command[gateway.command.indexOf("--port") + 1];
    expect(listenerPort).toBe("18789");
    expect(gateway.ports).toContain(`\${OPENCLAW_GATEWAY_PORT:-18789}:${listenerPort}`);
    for (const name of ["openclaw-gateway", "openclaw-cli"] as const) {
      expect(services[name]).toMatchObject({ env_file: [{ path: ".env", required: false }] });
      expect(
        services[name].volumes.filter(
          (value) =>
            value ===
            "${OPENCLAW_AUTH_PROFILE_SECRET_DIR:-${HOME:-/tmp}/.openclaw-auth-profile-secrets}:/home/node/.config/openclaw",
        ),
      ).toHaveLength(1);
      expect(services[name].environment, name).toMatchObject({
        OPENCLAW_HOME: "/home/node",
        OPENCLAW_STATE_DIR: "/home/node/.openclaw",
        OPENCLAW_CONFIG_PATH: "/home/node/.openclaw/openclaw.json",
        OPENCLAW_CONFIG_DIR: "/home/node/.openclaw",
        OPENCLAW_WORKSPACE_DIR: "/home/node/.openclaw/workspace",
        OPENCLAW_GATEWAY_PORT: listenerPort,
        OPENCLAW_GATEWAY_TOKEN: "${OPENCLAW_GATEWAY_TOKEN:-}",
      });
    }
  });

  it("Dockerfile ARG OPENCLAW_IMAGE_APT_PACKAGES must not have a default value", async () => {
    const dockerfile = await readFile(join(repoRoot, "Dockerfile"), "utf8");
    const argLine = dockerfile
      .split("\n")
      .find((line) => line.startsWith("ARG OPENCLAW_IMAGE_APT_PACKAGES"));
    expect(argLine).toBe("ARG OPENCLAW_IMAGE_APT_PACKAGES");
  });
});
