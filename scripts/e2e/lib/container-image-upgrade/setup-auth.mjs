import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  existsSync,
  chmodSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [source, image] = process.argv.slice(2);
assert(source && image, "Pass the source checkout and a preloaded OpenClaw Docker image.");
if (process.platform !== "linux" || process.getuid() === 0) {
  console.log("Skipped restored Docker config modes: requires a non-root Linux setup user.");
  process.exit(0);
}

const dockerHost =
  process.env.DOCKER_HOST ||
  execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
    encoding: "utf8",
  }).trim();
if (!dockerHost.startsWith("unix://")) {
  console.log("Skipped restored Docker config modes: requires a local Linux Docker socket.");
  process.exit(0);
}
const securityOptions = JSON.parse(
  execFileSync("docker", ["info", "--format", "{{json .SecurityOptions}}"], { encoding: "utf8" }),
);
if (securityOptions?.some((option) => /^(?:name=)?(?:rootless|userns)(?:,|$)/u.test(option))) {
  console.log("Skipped restored Docker config modes: requires host and container UIDs to match.");
  process.exit(0);
}
const composePlugin = execFileSync(
  "docker",
  [
    "info",
    "--format",
    '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}',
  ],
  { encoding: "utf8" },
).trim();
assert(composePlugin, "Docker Compose must be installed to exercise setup.");
const password = randomUUID();
// Exercise the actual producer and consumer without starting a Gateway for every
// quoting case. Node's parseEnv is not Docker Compose's dotenv implementation.
const setupSource = readFileSync(join(source, "scripts/docker/setup.sh"), "utf8");
const setupFunction = (name, next) => {
  const start = setupSource.indexOf(`${name}() {`);
  const end = setupSource.indexOf(`\n${next}() {`, start);
  assert(start >= 0 && end > start);
  return setupSource.slice(start, end);
};
const dotenvFunctions = `${setupFunction("read_saved_gateway_token", "sync_gateway_config")}\n${setupFunction("write_setup_env_value", "upsert_env")}`;
const dotenvCases = [
  "plain",
  "interior=equals",
  "apostrophe'value",
  "space value",
  "in#word",
  "space #hash",
  '"balanced"',
  "'balanced'",
  "back\\slash",
  "final\\",
  "literal${UNSET_FIXTURE}",
  "$TOKEN",
  " leading trailing ",
  "literal$$dollars",
];
const tableRoot = mkdtempSync(join(tmpdir(), "openclaw-compose-token-"));
try {
  for (const [index, value] of dotenvCases.entries()) {
    const result = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
${dotenvFunctions}
write_setup_env_value OPENCLAW_GATEWAY_TOKEN "$1" >"$2"
ENV_FILE="$2"
IMAGE_NAME="$3"
read_saved_gateway_token`,
        "compose-token-table",
        value,
        join(tableRoot, ".env"),
        image,
      ],
      {
        cwd: tableRoot,
        env: { ...process.env, OPENCLAW_GATEWAY_TOKEN: "ignored-parent-fixture" },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.equal(result.status, 0, `Compose token row ${index} failed`);
    assert.ok(result.stdout === value, `Compose token row ${index} changed bytes`);
  }
  console.log(`Docker Compose token serialization: ${dotenvCases.length} passed`);
} finally {
  rmSync(tableRoot, { recursive: true, force: true });
}
/** @satisfies {Array<[label: string, uid: number, auth: object | null, outcome: string, remote?: object]>} */
const cases = [
  ["implicit password", 1000, { password }, "password"],
  ["restored explicit password", 0, { mode: "password", password }, "password"],
  ["remote-only password", 1000, { mode: "password" }, "refuse", { password }],
  [
    "unresolved remote reference",
    1000,
    { mode: "password" },
    "refuse",
    { password: { source: "env", provider: "default", id: "MISSING_FIXTURE_PASSWORD" } },
  ],
  [
    "environment password",
    process.getuid(),
    { password: { source: "env", provider: "default", id: "FIXTURE_PASSWORD" } },
    "password",
  ],
  ["readable empty auth", process.getuid(), {}, "generate"],
  ["explicit loopback none", process.getuid(), { mode: "none" }, "generate"],
  ["non-loopback none", process.getuid(), { mode: "none" }, "refuse"],
  [
    "trusted proxy without shared credentials",
    process.getuid(),
    { mode: "trusted-proxy", trustedProxy: { userHeader: "x-fixture-identity" } },
    "refuse",
  ],
  ["restored empty auth", 0, {}, "generate"],
  ["readable config token", process.getuid(), { token: randomUUID() }, "reuse"],
  ["restored config token", 0, { token: randomUUID() }, "reuse"],
  [
    "setup token reference",
    1000,
    { token: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_TOKEN" } },
    "saved",
  ],
  ["included config token", 1000, { token: randomUUID() }, "reuse"],
  ["quoted config token", 1000, { token: '"quoted fixture"' }, "reuse"],
  ["comment-like config token", 1000, { token: "fixture #literal" }, "reuse"],
  ["readable JSON5 token", process.getuid(), { token: randomUUID() }, "reuse"],
  [
    "token reference",
    1000,
    { token: { source: "env", provider: "default", id: "FIXTURE_TOKEN" } },
    "refuse",
  ],
  [
    "ambiguous",
    1000,
    { password, token: { source: "env", provider: "default", id: "FIXTURE_TOKEN" } },
    "refuse",
  ],
  ["invalid", 0, null, "refuse"],
  ["read-only restore", 0, { mode: "password", password }, "refuse"],
];

for (const [label, uid, auth, outcome, remote] of cases) {
  const root = mkdtempSync(join(tmpdir(), "openclaw-restore-"));
  chmodSync(root, 0o711);
  const setup = join(root, "scripts/docker/setup.sh");
  const config = join(root, "config");
  const configFile = join(config, "openclaw.json");
  const dotenv = join(root, ".env");
  const overlay = join(root, "docker-compose.extra.yml");
  const composeFile = join(root, "docker-compose.yml");
  const project = "openclaw-auth-" + randomUUID();
  const env = {
    HOME: root,
    DOCKER_HOST: dockerHost,
    PATH: process.env.PATH,
    COMPOSE_PROJECT_NAME: project,
    OPENCLAW_CONFIG_DIR: config,
    OPENCLAW_WORKSPACE_DIR: join(root, "workspace"),
    OPENCLAW_AUTH_PROFILE_SECRET_DIR: join(root, "auth"),
    OPENCLAW_EXTRA_MOUNTS: join(root, "extra") + ":/fixture-extra:ro",
    OPENCLAW_IMAGE: image,
    OPENCLAW_SKIP_ONBOARDING: "1",
    OPENCLAW_GATEWAY_BIND: label === "non-loopback none" ? "lan" : "loopback",
    OPENCLAW_DISABLE_BONJOUR: "1",
  };
  const docker = (args, input) =>
    execFileSync("docker", args, {
      cwd: root,
      env,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  const compose = ["compose", "-p", project, "-f", composeFile];
  const savedToken = randomUUID();
  const marker =
    "RESTORE_FIXTURE=1\n" + (outcome === "saved" ? `OPENCLAW_GATEWAY_TOKEN=${savedToken}\n` : "");
  const previousOverlay = "services: {}\n";
  let seed;
  try {
    // Keep per-user Compose available without copying the operator's Docker config.
    const pluginDir = join(root, ".docker/cli-plugins");
    mkdirSync(pluginDir, { recursive: true });
    symlinkSync(composePlugin, join(pluginDir, "docker-compose"));
    for (const dir of [
      config,
      env.OPENCLAW_WORKSPACE_DIR,
      env.OPENCLAW_AUTH_PROFILE_SECRET_DIR,
      join(root, "extra"),
    ]) {
      mkdirSync(dir);
      chmodSync(dir, 0o777);
    }
    mkdirSync(join(root, "scripts/docker"), { recursive: true });
    cpSync(join(source, "scripts/docker/setup.sh"), setup);
    symlinkSync(join(source, "scripts/lib"), join(root, "scripts/lib"));
    // Start from the shipped Compose services and isolate their network and host ports.
    const original = docker([
      "compose",
      "--project-directory",
      root,
      "--env-file",
      "/dev/null",
      "-f",
      join(source, "docker-compose.yml"),
      "config",
      "--format",
      "json",
    ]);
    const definition = JSON.parse(original);
    const gateway = definition.services["openclaw-gateway"];
    // Compose config interpolated this field before setup selected the credential.
    for (const service of Object.values(definition.services)) {
      service.environment.OPENCLAW_GATEWAY_TOKEN = "${OPENCLAW_GATEWAY_TOKEN:-}";
    }
    delete gateway.ports;
    delete gateway.extra_hosts;
    delete gateway.networks;
    gateway.network_mode = "none";
    gateway.restart = "no";
    gateway.environment.FIXTURE_PASSWORD = password;
    gateway.environment.FIXTURE_TOKEN = randomUUID();
    const configMount = gateway.volumes.find(({ target }) => target === "/home/node/.openclaw");
    assert(configMount);
    const seedDir = join(root, "seed");
    mkdirSync(seedDir);
    seed = docker([
      "create",
      "--pull=never",
      "--user",
      `${uid}:${uid}`,
      "--network",
      "none",
      "--mount",
      "type=bind,src=" + config + ",dst=/fixture",
      "--entrypoint",
      "true",
      image,
    ]).trim();
    configMount.read_only = label === "read-only restore";
    if (configMount.read_only) {
      // The nested workspace bind needs its target before the parent goes read-only.
      // Otherwise runc refuses the container before the authentication probe runs.
      mkdirSync(join(config, "workspace"));
    }
    writeFileSync(composeFile, JSON.stringify(definition));
    writeFileSync(dotenv, marker);
    writeFileSync(overlay, previousOverlay);
    const rawConfig = auth
      ? JSON.stringify({
          gateway: {
            mode: "local",
            bind: "loopback",
            controlUi: { enabled: false },
            auth,
            remote,
            trustedProxies: auth.mode === "trusted-proxy" ? ["127.0.0.1"] : undefined,
          },
        })
      : "{";
    const configBytes =
      label === "included config token"
        ? JSON.stringify({ $include: "included.json" })
        : label === "readable JSON5 token"
          ? rawConfig.slice(0, -1) + ",}"
          : rawConfig;
    if (label === "included config token") {
      writeFileSync(join(config, "included.json"), rawConfig, { mode: 0o644 });
    }
    writeFileSync(join(seedDir, "openclaw.json"), configBytes, { mode: 0o600 });
    // Docker can apply the stopped container's user to archive entries. Both owners match the fixture.
    const archive = execFileSync("tar", [
      "--owner=" + uid,
      "--group=" + uid,
      "--mode=0600",
      "-C",
      seedDir,
      "-cf",
      "-",
      "openclaw.json",
    ]);
    docker(["cp", "-a", "-", seed + ":/fixture/"], archive);
    assert.equal(statSync(configFile).uid, uid, label);
    assert.equal(statSync(configFile).mode & 0o777, 0o600, label);
    if (uid === process.getuid()) {
      accessSync(configFile, constants.R_OK);
    } else {
      assert.throws(() => accessSync(configFile, constants.R_OK), { code: "EACCES" }, label);
    }
    let firstToken;
    for (const attempt of [1, 2]) {
      const result = spawnSync("bash", [setup, "--offline"], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 180000,
      });
      const starts = outcome !== "refuse";
      if (result.status !== (starts ? 0 : 1)) {
        // Keep a failed installed-image run diagnosable without logging even the
        // fixture credentials. These are the only secret values this fixture owns.
        let diagnostic = `${result.stdout}\n${result.stderr}`;
        for (const value of [
          root,
          password,
          savedToken,
          auth?.token,
          gateway.environment.FIXTURE_TOKEN,
        ]) {
          if (typeof value === "string" && value) {
            diagnostic = diagnostic.replaceAll(value, "<fixture>");
          }
        }
        console.error(diagnostic.slice(-8192));
      }
      assert.equal(result.status, starts ? 0 : 1, label + " attempt " + attempt);
      if (starts) {
        const resolvedCompose = JSON.parse(docker([...compose, "config", "--format", "json"]));
        const token =
          resolvedCompose.services["openclaw-gateway"].environment.OPENCLAW_GATEWAY_TOKEN;
        if (outcome === "generate") {
          assert.ok(/^[a-f0-9]{64}$/u.test(token), label);
        }
        if (outcome === "reuse") {
          assert.ok(token === auth.token, label);
        }
        if (outcome === "saved") {
          assert.ok(token === savedToken, label);
        }
        if (outcome === "password") {
          assert.ok(token === "", label);
        }
        if (attempt === 1) {
          firstToken = token;
        } else {
          assert.ok(token === firstToken, label + " changed credentials on retry");
        }
        const health = docker([
          ...compose,
          "exec",
          "-T",
          "openclaw-gateway",
          "node",
          "dist/index.js",
          "gateway",
          "health",
          "--json",
        ]);
        assert.equal(JSON.parse(health).ok, true, label);
        if (auth.mode === "none") {
          const mode = docker([
            ...compose,
            "exec",
            "-T",
            "openclaw-gateway",
            "node",
            "dist/index.js",
            "config",
            "get",
            "gateway.auth.mode",
          ]);
          assert.equal(mode.trim(), "none", label);
        }
      } else {
        assert.ok(
          result.stderr.includes("Cannot confirm authentication"),
          label + " expected auth refusal",
        );
        assert.ok(readFileSync(dotenv, "utf8") === marker, label + " replaced .env");
        assert.ok(readFileSync(overlay, "utf8") === previousOverlay, label + " replaced overlay");
        if (label === "remote-only password") {
          // Repair leaves mode-0600 config owned by the image user, not necessarily this host UID.
          const configDigest = docker([
            "run",
            "--rm",
            "--pull=never",
            "--network",
            "none",
            "--log-driver",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--user",
            "node",
            "--mount",
            "type=bind,src=" + config + ",dst=/fixture,readonly",
            "--entrypoint",
            "node",
            image,
            "-e",
            'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync("/fixture/openclaw.json")).digest("hex"))',
          ]);
          assert.equal(
            configDigest,
            createHash("sha256").update(configBytes).digest("hex"),
            label + " replaced config",
          );
        }
        assert.equal(
          existsSync(join(config, "state", "openclaw.sqlite")),
          false,
          label + " wrote health/audit state",
        );
        assert.equal(docker([...compose, "ps", "--status", "running", "-q"]).trim(), "");
      }
      docker([...compose, "down", "--remove-orphans", "--timeout", "2"]);
    }
    console.log("Offline restored-config setup and retry:", label, outcome);
  } finally {
    try {
      if (seed) {
        docker(["rm", seed]);
      }
      if (existsSync(composeFile)) {
        docker([...compose, "down", "--remove-orphans", "--timeout", "2"]);
      }
    } finally {
      try {
        if (seed) {
          // Return directory access to the fixture owner. Files can be unlinked regardless of their UID.
          docker([
            "run",
            "--pull=never",
            "--rm",
            "--network",
            "none",
            "--cap-drop",
            "ALL",
            "--user",
            "1000:1000",
            "--mount",
            "type=bind,src=" + root + ",dst=/fixture",
            "--entrypoint",
            "/usr/bin/find",
            image,
            "-P",
            "/fixture/config",
            "/fixture/auth",
            "/fixture/workspace",
            "!",
            "-readable",
            "-prune",
            "-o",
            "-type",
            "d",
            "-uid",
            "1000",
            "-exec",
            "/usr/bin/chmod",
            "0777",
            "{}",
            "+",
          ]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}
