import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import "./test-helpers/service-audit-mocks.js";
import { resolveLaunchAgentPlistPath } from "./launchd-service-files.js";
import {
  auditGatewayServiceConfig as inspectGatewayServiceConfig,
  checkManagedServiceEnvDrift,
  checkTokenDrift,
  needsNodeRuntimeMigration,
  SERVICE_AUDIT_CODES as codes,
} from "./service-audit.js";
import { buildServiceEnvironment } from "./service-env.js";
import { nativeExit } from "./systemd-exec.test-support.js";
import {
  execSystemctlMock,
  execSystemctlUserMock,
  hasIssue,
  resetServiceAuditMocks,
  resolveBunRuntimeInfoMock,
  resolveNodeRuntimeInfoMock,
} from "./test-helpers/service-audit-fixtures.js";
import { seedCompletedRuntimePinMigration } from "./test-helpers/service-audit-runtime-pin.js";

const isWSLMock = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../infra/wsl.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/wsl.js")>()),
  isWSL: isWSLMock,
}));

type AuditOptions = Parameters<typeof inspectGatewayServiceConfig>[0];
type Audit = Awaited<ReturnType<typeof inspectGatewayServiceConfig>>;
const findIssue = (result: Audit, code: string) =>
  result.issues.find((entry) => entry.code === code);
function expectIssue(result: Audit, code: string, fields: Record<string, unknown>) {
  expect(findIssue(result, code)).toMatchObject({ code, ...fields });
}
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let runtimePinStateDir: string;
beforeEach(() => {
  resetServiceAuditMocks();
  isWSLMock.mockResolvedValue(false);
  runtimePinStateDir = tempDirs.make("service-audit-runtime-pin-");
});

async function audit(
  command: Partial<NonNullable<AuditOptions["command"]>> | null = {},
  options: Partial<Omit<AuditOptions, "command">> = {},
) {
  const env = {
    HOME: "/tmp",
    ...options.env,
    OPENCLAW_STATE_DIR: options.env?.OPENCLAW_STATE_DIR ?? runtimePinStateDir,
  };
  await seedCompletedRuntimePinMigration(env);
  return inspectGatewayServiceConfig({
    platform: "linux",
    ...options,
    env,
    command:
      command === null
        ? null
        : {
            programArguments: ["/usr/bin/node", "gateway"],
            environment: { PATH: "/usr/local/bin:/usr/bin:/bin" },
            ...command,
          },
  });
}

function minimalPath(platform: NodeJS.Platform, env: AuditOptions["env"]) {
  const servicePath = buildServiceEnvironment({ platform, env, port: 18789 }).PATH;
  if (!servicePath) {
    throw new Error("expected managed service PATH");
  }
  return servicePath;
}

function runtimeInfo(version: string, sqliteVersion: string | null, text = sqliteVersion !== null) {
  const available = sqliteVersion !== null;
  return {
    version,
    sqliteVersion,
    nodeSharedSqlite: false,
    sqliteProbe: { available, version: sqliteVersion, text, blob: available, json: available },
  };
}

it("reports pending pin migration without recommending a different runtime", async () => {
  const result = await inspectGatewayServiceConfig({
    env: { HOME: runtimePinStateDir, OPENCLAW_STATE_DIR: runtimePinStateDir },
    platform: "linux",
    command: {
      programArguments: ["/home/user/.nvm/versions/node/v24.21.0/bin/node", "gateway"],
    },
  });
  expect(result.runtimeNote).toBe("Runtime pin migration pending; run openclaw doctor.");
  expect(hasIssue(result, codes.gatewayRuntimeNodeVersionManager)).toBe(false);
  expect(hasIssue(result, codes.gatewayRuntimeNodeSystemMissing)).toBe(false);
});

it.skipIf(process.platform !== "darwin")("audits binary LaunchAgent startup flags", async () => {
  const env = { HOME: tempDirs.make("launchd-policy-") };
  const plistPath = resolveLaunchAgentPlistPath(env);
  await fs.mkdir(path.dirname(plistPath), { recursive: true });
  execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", plistPath, "--", "-"], {
    input: `<plist><dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>`,
  });

  const result = await audit(null, { env, platform: "darwin" });
  const issueCodes = result.issues.map((issue) => issue.code);
  expect(issueCodes).not.toContain("launchd-run-at-load");
  expect(issueCodes).toContain("launchd-keep-alive");
});

const auditBun = () =>
  audit({ programArguments: ["/opt/homebrew/bin/bun", "gateway"] }, { platform: "darwin" });

it.each([undefined, "Cannot use SQLite library /opt/broken/libsqlite3.dylib: missing file."])(
  "reports unsupported Bun with SQLite selection error %s",
  async (sqliteSelectionError) => {
    const sqliteVersion = sqliteSelectionError ? null : "3.51.2";
    resolveBunRuntimeInfoMock.mockResolvedValue({
      ...runtimeInfo(sqliteSelectionError ? "1.4.4" : "1.4.0", sqliteVersion),
      status: "unsupported",
      sqliteSelectionError,
    });
    const result = await auditBun();
    expectIssue(result, codes.gatewayRuntimeBun, {
      message: expect.stringContaining("Bun 1.4.4+ with WAL-reset-safe node:sqlite is required"),
      detail: sqliteSelectionError
        ? `/opt/homebrew/bin/bun: ${sqliteSelectionError}`
        : "/opt/homebrew/bin/bun",
    });
  },
);

it.each([false, true])("reports Node capability status (supported=%s)", async (supported) => {
  const message = "SQLite truncates TEXT at NUL.";
  resolveNodeRuntimeInfoMock.mockResolvedValue({
    ...runtimeInfo("26.12.1", "3.53.4", supported),
    status: supported ? "supported" : "unsupported",
    ...(!supported ? { capabilityError: message } : {}),
  });
  const result = await audit();
  if (supported) {
    expect(result.runtimeNote).toBeUndefined();
    expect(hasIssue(result, codes.gatewayRuntimeNode)).toBe(false);
  } else {
    expectIssue(result, codes.gatewayRuntimeNode, { message, detail: "/usr/bin/node" });
  }
  expect(needsNodeRuntimeMigration(result.issues)).toBe(!supported);
});

it.each(["bun", "node"])("preserves %s probe failure without migration", async (runtime) => {
  const error = new Error(`${runtime} runtime probe: access denied`);
  const probe = runtime === "bun" ? resolveBunRuntimeInfoMock : resolveNodeRuntimeInfoMock;
  probe.mockResolvedValue({ status: "probe-failed", error });
  const result = await (runtime === "bun"
    ? auditBun()
    : audit({ environment: undefined }, { timeoutMs: 1234 }));
  if (runtime === "bun") {
    expect(hasIssue(result, codes.gatewayRuntimeBun)).toBe(false);
  }
  expectIssue(result, codes.gatewayRuntimeProbeFailed, { detail: error.message });
  expect(needsNodeRuntimeMigration(result.issues)).toBe(false);
});
it("flags version-managed runtimes and missing macOS system directories", async () => {
  const bin = "/Users/test/.nvm/versions/node/v22.0.0/bin";
  const result = await audit(
    {
      programArguments: [`${bin}/node`, "gateway"],
      environment: { PATH: `/usr/bin:/bin:${bin}` },
    },
    { platform: "darwin" },
  );
  expect(hasIssue(result, codes.gatewayRuntimeNodeVersionManager)).toBe(true);
  expect(hasIssue(result, codes.gatewayPathNonMinimal)).toBe(true);
  const missing = findIssue(result, codes.gatewayPathMissingDirs);
  expect(missing?.message).toContain("/opt/homebrew/bin");
  expect(missing?.message).toContain("/opt/homebrew/sbin");
});

it("allows the expected active bin while rejecting unrelated manager paths", async () => {
  const env = { HOME: "/Users/testuser" };
  const expectedServicePath = [
    "/opt/homebrew/opt/node/bin",
    "/Users/testuser/Library/pnpm",
    minimalPath("darwin", env),
  ].join(":");
  const result = await audit(
    {
      programArguments: ["/opt/homebrew/opt/node/bin/node", "gateway"],
      environment: { PATH: `${expectedServicePath}:/Users/testuser/.asdf/shims` },
    },
    { env, platform: "darwin", expectedServicePath },
  );
  expect(hasIssue(result, codes.gatewayPathMissingDirs)).toBe(false);
  expectIssue(result, codes.gatewayPathNonMinimal, { detail: "/Users/testuser/.asdf/shims" });
});

it.each(["current/bin", "aliases/default/bin"])(
  "accepts fnm without the equivalent %s",
  async (omitted) => {
    const env = {
      HOME: "/tmp/openclaw-testuser",
      FNM_DIR: "/tmp/openclaw-testuser/.local/share/fnm",
    };
    const servicePath = minimalPath("linux", env)
      .split(":")
      .filter((entry) => !entry.endsWith(`/fnm/${omitted}`))
      .join(":");
    const result = await audit({ environment: { PATH: servicePath } }, { env });
    expect(hasIssue(result, codes.gatewayPathMissingDirs)).toBe(false);
  },
);
it.each([
  ["/usr/local/bin/helper", "-lc"],
  ["/bin/zsh", "-l"],
])("audits gateway tokens for %s %s", async (executable, flag) => {
  const result = await audit(
    {
      programArguments: [executable, flag, "exec node gateway --port 18890"],
      environment: {},
    },
    { platform: "darwin", expectedPort: 18889 },
  );
  expect(hasIssue(result, codes.gatewayCommandMissing)).toBe(true);
  expect(hasIssue(result, codes.gatewayPortMismatch)).toBe(false);
  expect(hasIssue(result, codes.gatewayPathMissing)).toBe(true);
});

it.each([
  { args: ["--port", "18789", "--port=18888"], detail: undefined },
  { args: ["--port", "--port=18888"], detail: "--port=18888 -> 18888" },
])("audits the final unconsumed port flag: $args", async ({ args, detail }) => {
  const result = await audit(
    { programArguments: ["/usr/bin/node", "entry.js", "gateway", ...args], environment: {} },
    { platform: "win32", expectedPort: 18888 },
  );
  const issue = result.issues.find((entry) => entry.code === codes.gatewayPortMismatch);
  if (detail === undefined) {
    expect(issue).toBeUndefined();
  } else {
    expect(issue).toMatchObject({ code: codes.gatewayPortMismatch, detail, level: "recommended" });
  }
});
it("classifies expired egress trust as repairable drift, not a custom setting", async () => {
  const expectedCommand = {
    programArguments: ["/usr/bin/node", "/opt/openclaw/openclaw.mjs", "gateway"],
    environment: { PATH: "/usr/local/bin:/usr/bin:/bin", CUSTOM_SETTING: "retained" },
  };
  const result = await audit(
    {
      ...expectedCommand,
      environment: {
        ...expectedCommand.environment,
        NODE_EXTRA_CA_CERTS: "/state/a/secret-egress-proxy/gateway-expired/trust-bundle.pem",
      },
    },
    { expectedCommand },
  );
  expectIssue(result, "gateway-egress-proxy-env-embedded", {
    environmentKeys: ["NODE_EXTRA_CA_CERTS"],
  });
  expect(result.definitionDrift).toContainEqual(
    expect.objectContaining({
      kind: "outdated",
      key: "Environment.NODE_EXTRA_CA_CERTS",
    }),
  );
  expect(result.definitionDrift).not.toContainEqual(
    expect.objectContaining({ kind: "unknown-edit" }),
  );
});

it.each([
  { source: undefined, token: "old-token", embedded: true, mismatch: true },
  { source: "inline-and-file", token: "new-token", embedded: true, mismatch: false },
  { source: "file", token: "old-token", embedded: false, mismatch: false },
] as const)(
  "reports only exposed values for source $source",
  async ({ source, token, embedded, mismatch }) => {
    const environment = {
      OPENCLAW_GATEWAY_TOKEN: token,
      OPENCLAW_GATEWAY_PASSWORD: "active-password",
      OPENROUTER_API_KEY: "or-test",
      TAVILY_API_KEY: "tvly-test",
      HTTP_PROXY: "http://proxy.local:7890",
      HTTPS_PROXY: "https://proxy.local:7890",
      NO_PROXY: "localhost,127.0.0.1",
      https_proxy: "https://lowercase.local:7890",
    };
    const result = await audit(
      {
        environment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENROUTER_API_KEY",
          ...environment,
        },
        environmentValueSources:
          source === undefined
            ? undefined
            : Object.fromEntries(
                Object.keys(environment).map((key) => [
                  key.startsWith("OPENCLAW_") ? key : key.toLowerCase(),
                  source,
                ]),
              ),
      },
      { expectedGatewayToken: "new-token", expectedManagedServiceEnvKeys: ["TAVILY_API_KEY"] },
    );
    expect(hasIssue(result, codes.gatewayTokenEmbedded)).toBe(embedded);
    expect(hasIssue(result, codes.gatewayTokenMismatch)).toBe(mismatch);
    expect(hasIssue(result, codes.gatewayPasswordEmbedded)).toBe(embedded);
    const managed = findIssue(result, codes.gatewayManagedEnvEmbedded);
    const proxy = findIssue(result, codes.gatewayProxyEnvEmbedded);
    if (embedded) {
      expect(managed?.environmentKeys).toEqual(["OPENROUTER_API_KEY", "TAVILY_API_KEY"]);
      expect(proxy?.environmentKeys).toEqual(
        "HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy".split(" "),
      );
      expect(proxy?.detail).toContain("HTTPS_PROXY");
    } else {
      expect(managed).toBeUndefined();
      expect(proxy).toBeUndefined();
    }
    expect(JSON.stringify(result.issues)).not.toMatch(
      /old-token|new-token|active-password|tvly-test|or-test|proxy\.local|lowercase\.local/,
    );
  },
);
it("compares normalized service tokens", () => {
  expect(
    checkTokenDrift({ serviceToken: "same-token\r\n", configToken: " same-token " }),
  ).toBeNull();
});
describe("auditGatewayServiceConfig systemd", () => {
  let home: string;
  let unitPath: string;
  beforeEach(() => {
    home = tempDirs.make("openclaw-service-audit-");
    unitPath = path.join(home, ".config/systemd/user/openclaw-audit.service");
  });
  const env = () => ({ HOME: home, OPENCLAW_SYSTEMD_UNIT: "openclaw-audit.service" });
  const auditUnit = (timeoutMs?: number) => audit({}, { env: env(), timeoutMs });
  const network = ["After=network-online.target", "Wants=network-online.target", "RestartSec=5"];
  async function writeUnit(lines: string[]) {
    const isUnitKey = (line: string) => /^(?:After|Wants)=/.test(line);
    await fs.mkdir(path.dirname(unitPath), { recursive: true });
    await fs.writeFile(
      unitPath,
      [
        "[Unit]",
        ...lines.filter(isUnitKey),
        "[Service]",
        "Delegate=yes",
        "DelegateSubgroup=gateway",
        ...lines.filter((line) => !isUnitKey(line)),
        "ExecStart=/usr/bin/node gateway",
        "",
      ].join("\n"),
    );
  }
  function manager(
    lines: string[],
    managerEnv: string[] | null = [],
    managerEnvExtra?: { stdoutTruncatedBytes?: number },
  ) {
    const showOutput = nativeExit(
      ["Delegate=yes", "DelegateSubgroup=gateway", ...lines].join("\n"),
    );
    execSystemctlUserMock.mockImplementation(async (_env, args) =>
      args[0] === "show-environment"
        ? managerEnv === null
          ? { stdout: "", stderr: "systemd unavailable", code: 1, termination: "exit" }
          : { ...nativeExit(managerEnv.join("\n")), ...managerEnvExtra }
        : showOutput,
    );
  }
  async function drainingUnit() {
    await writeUnit([...network, "KillMode=mixed", "TimeoutStopSec=330"]);
  }
  const systemdCodes = (result: Awaited<ReturnType<typeof audit>>) =>
    result.issues.filter((issue) => issue.code.startsWith("systemd-")).map((issue) => issue.code);
  it.each([
    {
      unit: ["Delegate=yes", "DelegateSubgroup=gateway"],
      effective: [
        ...network,
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=330s",
        "Delegate=no",
      ],
      expected: [codes.systemdExecDelegation],
    },
    {
      unit: ["Delegate=yes", "DelegateSubgroup=gateway"],
      effective: [
        ...network,
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=330s",
        "DelegateSubgroup=",
      ],
      expected: [codes.systemdExecDelegation],
    },
    {
      unit: ["KillMode=mixed"],
      effective: ["KillMode=control-group"],
      expected: [
        codes.systemdStopTimeout,
        codes.systemdAfterNetworkOnline,
        codes.systemdWantsNetworkOnline,
        codes.systemdRestartSec,
        codes.systemdKillModeControlGroup,
      ],
    },
    {
      unit: ["Wants=network-online.target", "RestartSec=100ms", "KillMode=control-group"],
      effective: [
        "After=basic.target network-online.target",
        "Wants=basic.target",
        "RestartUSec=5s",
        "KillMode=mixed",
      ],
      expected: [codes.systemdStopTimeout, codes.systemdWantsNetworkOnline],
    },
  ])("uses manager settings wholesale over $unit", async ({ unit, effective, expected }) => {
    await writeUnit(unit);
    manager(["LoadState=loaded", ...effective]);
    expect(systemdCodes(await auditUnit(321))).toEqual(expected);
  });

  it.each([
    ["5s", true, false],
    ["5s", true, true],
    ["1min 30s", false, true],
    ["0", false, false],
    ["infinity", false, false],
    [undefined, false, false],
  ] as const)(
    "reports host shutdown limits separately ($0, WSL=$2)",
    async (timeout, warned, wsl) => {
      await drainingUnit();
      isWSLMock.mockResolvedValue(wsl);
      manager([
        "LoadState=loaded",
        ...network.slice(0, 2),
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=5min 30s",
        "ControlGroup=/user.slice/user-1000.slice/user@1000.service/app.slice/openclaw-audit.service",
      ]);
      execSystemctlMock.mockResolvedValue(
        nativeExit(
          timeout ? `LoadState=loaded\nTimeoutStopUSec=${timeout}` : "",
          "",
          timeout ? 0 : 1,
        ),
      );
      const result = await auditUnit(321);
      expect(systemdCodes(result)).toEqual(warned ? ["systemd-user-manager-stop-timeout"] : []);
      if (warned) {
        expectIssue(result, codes.systemdUserManagerStopTimeout, {
          message: expect.stringContaining(
            "/etc/systemd/system/user@1000.service.d/zz-openclaw-stop-timeout.conf",
          ),
          detail: "user@1000.service: 5s (system manager)",
        });
        const message = findIssue(result, codes.systemdUserManagerStopTimeout)?.message;
        expect(message?.includes("initTimeout under [boot] in /etc/wsl.conf")).toBe(wsl);
      }
    },
  );

  it("does not repair masked manager defaults or fall back to the base unit", async () => {
    await writeUnit(["KillMode=control-group"]);
    manager([
      "Wants=",
      "After=",
      "LoadState=masked",
      "RestartUSec=100ms",
      "KillMode=control-group",
    ]);
    expect(systemdCodes(await auditUnit())).toEqual([]);
  });

  it.each([
    ["no", "memory pids", "cpu memory pids", "cpu, io", true],
    ["yes", "cpu memory pids", "cpu memory pids", "io", true],
    ["no", "cpu memory pids", "cpu io memory", "io", false],
  ] as const)(
    "distinguishes missing service and user-manager controllers (%s, %s, %s)",
    async (delegate, service, parent, missing, host) => {
      await drainingUnit();
      const user = "/user.slice/user-1234.slice/user@1234.service";
      const group = `${user}/app.slice/openclaw-audit.service`;
      manager([
        "LoadState=loaded",
        "ActiveState=active",
        `ControlGroup=${group}`,
        `Delegate=${delegate}`,
      ]);
      const read = fs.readFile.bind(fs);
      using _ = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
        if (args[0] === path.join("/sys/fs/cgroup", group, "cgroup.controllers")) {
          return service;
        }
        if (args[0] === path.join("/sys/fs/cgroup", user, "cgroup.controllers")) {
          return parent;
        }
        return read(...args);
      });
      const issue = findIssue(await auditUnit(), codes.systemdExecDelegation);
      expect(issue?.message).toContain(`missing: ${missing}`);
      if (host) {
        expect(issue?.message).toContain("user@1234.service lacks io");
        expect(issue?.message).toContain("/etc/systemd/system/user@1234.service.d/override.conf");
        expect(issue?.message).toContain("Delegate=pids memory cpu io");
        expect(issue?.message).toContain("host controller support and enclosing slice policy");
        expect(issue?.message).toContain("daemon-reload and recheck delegation");
        expect(issue?.message).toContain("reboot");
        expect(issue?.message).not.toContain("doctor --fix");
        expect(issue?.repair).toBe("host");
      } else {
        expect(issue?.message).toContain("Delegate=yes");
        expect(issue?.repair).toBeUndefined();
      }
    },
  );

  it("distinguishes recent delegation changes from persistent controller restrictions", async () => {
    await drainingUnit();
    const user = "/user.slice/user-1234.slice/user@1234.service";
    const group = `${user}/app.slice/openclaw-audit.service`;
    manager([
      "LoadState=loaded",
      "ActiveState=active",
      `ControlGroup=${group}`,
      "Delegate=yes",
      "DelegateSubgroup=gateway",
    ]);
    const read = fs.readFile.bind(fs);
    using _ = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (args[0] === path.join("/sys/fs/cgroup", group, "cgroup.controllers")) {
        return "cpu memory pids";
      }
      if (args[0] === path.join("/sys/fs/cgroup", user, "cgroup.controllers")) {
        return "cpu io memory";
      }
      return read(...args);
    });
    const issue = findIssue(await auditUnit(), codes.systemdExecDelegation);
    expect(issue?.message).toContain("missing: io");
    expect(issue?.message).toContain("user@1234.service lists io");
    expect(issue?.message).toContain(
      "If you just changed delegation, run systemctl --user daemon-reexec",
    );
    expect(issue?.message).toContain("restart the Gateway");
    expect(issue?.message).toContain("enclosing slices");
    expect(issue?.message).toContain("DisableControllers=");
    expect(issue?.repair).toBe("host");
  });

  it("keeps the generic delegation advice when the user-manager controllers are unreadable", async () => {
    await drainingUnit();
    const user = "/user.slice/user-1234.slice/user@1234.service";
    const group = `${user}/app.slice/openclaw-audit.service`;
    manager([
      "LoadState=loaded",
      "ActiveState=active",
      `ControlGroup=${group}`,
      "Delegate=yes",
      "DelegateSubgroup=gateway",
    ]);
    const read = fs.readFile.bind(fs);
    using _ = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (args[0] === path.join("/sys/fs/cgroup", group, "cgroup.controllers")) {
        return "cpu memory pids";
      }
      if (args[0] === path.join("/sys/fs/cgroup", user, "cgroup.controllers")) {
        throw new Error("unreadable");
      }
      return read(...args);
    });
    const issue = findIssue(await auditUnit(), codes.systemdExecDelegation);
    expect(issue?.message).toContain("Inspect controller delegation");
    expect(issue?.message).not.toContain("lists io");
    expect(issue?.repair).toBe("host");
  });

  it("reports an older manager's missing subgroup support as a host repair", async () => {
    await drainingUnit();
    execSystemctlUserMock.mockResolvedValueOnce(nativeExit("LoadState=loaded\nDelegate=yes\n"));
    expectIssue(await auditUnit(), codes.systemdExecDelegation, {
      repair: "host",
      message: expect.stringContaining("systemd 254+"),
    });
  });

  it.each([
    ["KillMode=none", codes.systemdKillModeProcessOrNone],
    ["KillMode=", codes.systemdKillModeControlGroup],
    ["TimeoutStopSec=infinity", undefined],
    ["TimeoutStopSec=0", undefined],
    ["TimeoutStopSec=invalid", codes.systemdStopTimeout],
  ] as const)(
    "audits base-unit %s when the manager is unavailable",
    async (directive, issueCode) => {
      await writeUnit([
        ...network,
        ...(directive.startsWith("KillMode=") ? [] : ["KillMode=mixed"]),
        directive,
      ]);
      const result = await audit(null, { env: env() });
      if (issueCode) {
        expectIssue(result, issueCode, {
          level: "recommended",
          detail: expect.stringContaining(unitPath),
          ...(issueCode === codes.systemdStopTimeout
            ? { message: expect.stringContaining("TimeoutStopSec=330") }
            : {}),
        });
      } else {
        expect(hasIssue(result, codes.systemdStopTimeout)).toBe(false);
      }
    },
  );

  it("finds credentials in an orphaned backup without revealing them", async () => {
    await fs.mkdir(path.dirname(unitPath), { recursive: true });
    await fs.writeFile(
      `${unitPath}.bak`,
      'Environment = "OPENCLAW_GATEWAY_TOKEN=audit-token" SAFE=kept \\\n  "OPENCLAW_GATEWAY_PASSWORD=audit-password"\n',
      { mode: 0o600 },
    );
    const result = await audit(null, { env: env() });
    expectIssue(result, codes.systemdUnitBackupUnsafe, {
      level: "recommended",
      detail: expect.stringContaining("OPENCLAW_GATEWAY_PASSWORD, OPENCLAW_GATEWAY_TOKEN"),
    });
    expect(JSON.stringify(result.issues)).not.toMatch(/audit-token|audit-password/);
  });

  it("flags permissive backup modes without embedded credentials", async () => {
    await writeUnit([...network, "KillMode=control-group"]);
    await fs.writeFile(`${unitPath}.bak`, "Environment=OPERATOR_SETTING=kept\n");
    await fs.chmod(`${unitPath}.bak`, 0o644);
    const result = await auditUnit();
    expectIssue(result, codes.systemdUnitBackupUnsafe, {
      level: "recommended",
      detail: expect.stringContaining("mode: 644"),
    });
  });

  it("reports a backup inspection failure", async () => {
    await drainingUnit();
    const backupPath = `${unitPath}.bak`;
    const lstat = fs.lstat;
    const inspection = vi
      .spyOn(fs, "lstat")
      .mockImplementation((...args) =>
        args[0] === backupPath
          ? Promise.reject(
              Object.assign(new Error("synthetic backup inspection failure"), { code: "EACCES" }),
            )
          : lstat(...args),
      );
    try {
      const result = await auditUnit();
      expect(result.definitionDriftError).toBe(
        `Systemd service backup could not be inspected; check ${backupPath} and retry the service audit.`,
      );
      expect(systemdCodes(result)).toEqual([]);
    } finally {
      inspection.mockRestore();
    }
  });

  it("reports missing MALLOC_ARENA_MAX with outdated drift on Linux systemd", async () => {
    await drainingUnit();
    manager([
      "LoadState=loaded",
      ...network.slice(0, 2),
      "RestartUSec=5s",
      "KillMode=mixed",
      "TimeoutStopUSec=5min 30s",
    ]);
    const result = await audit(
      {
        sourcePath: unitPath,
        definitionPaths: [unitPath],
      },
      {
        env: { ...env(), OPENCLAW_PROFILE: "test" },
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
      },
    );
    expectIssue(result, codes.gatewayMallocArenaMaxMissing, {
      level: "recommended",
      environmentKeys: ["MALLOC_ARENA_MAX"],
      message: expect.stringMatching(
        /planned value 2 on Linux.*openclaw --profile test gateway install --force/,
      ),
    });
    expect(result.definitionDrift).toContainEqual({
      kind: "outdated",
      key: "Environment.MALLOC_ARENA_MAX",
      current: null,
      expected: "2",
      sourcePath: unitPath,
      message: expect.stringContaining("Environment.MALLOC_ARENA_MAX"),
    });
  });

  it("describes a configured allocator value as the planned value rather than default", async () => {
    await drainingUnit();
    manager([
      "LoadState=loaded",
      ...network.slice(0, 2),
      "RestartUSec=5s",
      "KillMode=mixed",
      "TimeoutStopUSec=5min 30s",
    ]);
    const result = await audit(
      {
        sourcePath: unitPath,
        definitionPaths: [unitPath],
      },
      {
        env: env(),
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "6" },
      },
    );
    expectIssue(result, codes.gatewayMallocArenaMaxMissing, {
      level: "recommended",
      environmentKeys: ["MALLOC_ARENA_MAX"],
      message: expect.stringContaining("planned value 6 on Linux"),
    });
    expect(findIssue(result, codes.gatewayMallocArenaMaxMissing)?.message).not.toContain(
      "default 6",
    );
  });

  it.each(["4", "8", "", "0"] as const)(
    "preserves custom owner MALLOC_ARENA_MAX=%j without findings or drift",
    async (value) => {
      await drainingUnit();
      manager([
        "LoadState=loaded",
        ...network.slice(0, 2),
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=5min 30s",
      ]);
      const result = await audit(
        {
          environment: { PATH: "/usr/local/bin:/usr/bin:/bin", MALLOC_ARENA_MAX: value },
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        },
        {
          env: env(),
          expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
        },
      );
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(false);
      expect(result.definitionDrift ?? []).not.toContainEqual(
        expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
      );
    },
  );

  it.each([
    {
      name: "bare UnsetEnvironment",
      command: {
        mallocArenaMaxUnset: "any" as const,
        managedOverrides: {
          environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
        },
      },
      unitLines: [],
    },
    {
      name: "matching value-specific UnsetEnvironment",
      command: {
        mallocArenaMaxUnset: ["2"],
        managedOverrides: {
          environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
        },
      },
      unitLines: [],
    },
    {
      name: "drop-in inline Environment reset",
      command: { managedOverrides: { environment: { resetInline: true as const } } },
      unitLines: [],
    },
    {
      name: "drop-in assignment followed by matching value-specific UnsetEnvironment",
      command: {
        mallocArenaMaxUnset: ["8"],
        managedOverrides: { environment: { keys: ["MALLOC_ARENA_MAX"] } },
      },
      unitLines: [],
    },
    {
      name: "base-unit bare UnsetEnvironment",
      command: { mallocArenaMaxUnset: "any" as const },
      unitLines: ["UnsetEnvironment=MALLOC_ARENA_MAX"],
    },
    {
      name: "base-unit matching value-specific UnsetEnvironment",
      command: { mallocArenaMaxUnset: ["2"] },
      unitLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=2"],
    },
  ])("respects intentional MALLOC_ARENA_MAX unset via $name", async ({ command, unitLines }) => {
    await writeUnit([...network, "KillMode=mixed", "TimeoutStopSec=330", ...unitLines]);
    manager([
      "LoadState=loaded",
      ...network.slice(0, 2),
      "RestartUSec=5s",
      "KillMode=mixed",
      "TimeoutStopUSec=5min 30s",
    ]);
    const result = await audit(
      {
        ...command,
        sourcePath: unitPath,
        definitionPaths: [unitPath],
      },
      {
        env: env(),
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
      },
    );
    expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(false);
    expect(result.definitionDrift ?? []).not.toContainEqual(
      expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
    );
  });

  it.each([
    {
      name: "drop-in value-specific UnsetEnvironment for a different value",
      command: {
        mallocArenaMaxUnset: ["8"],
        managedDefinition: {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          environment: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        },
        managedOverrides: {
          environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
        },
      },
      unitLines: [],
      dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=8"],
      expectUnknownEdit: false,
    },
    {
      name: "base-unit value-specific UnsetEnvironment for a different value",
      command: { mallocArenaMaxUnset: ["8"] },
      unitLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=8"],
      dropInLines: undefined,
      expectUnknownEdit: true,
    },
    {
      name: "base-unit custom MemoryMax=1G",
      command: {},
      unitLines: ["MemoryMax=1G"],
      dropInLines: undefined,
      expectUnknownEdit: true,
    },
    {
      name: "unrelated drop-in and unset",
      command: {
        managedDefinition: {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          environment: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        },
        managedOverrides: { environment: { keys: ["OTHER_VAR"], unsetOnlyKeys: ["OTHER_VAR"] } },
      },
      unitLines: [],
      dropInLines: ["UnsetEnvironment=OTHER_VAR"],
      expectUnknownEdit: true,
    },
    {
      name: "mixed drop-in MALLOC_ARENA_MAX and unrelated unset",
      command: {
        mallocArenaMaxUnset: ["8"],
        managedDefinition: {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          environment: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        },
        managedOverrides: {
          environment: {
            keys: ["MALLOC_ARENA_MAX", "OTHER_VAR"],
            unsetOnlyKeys: ["MALLOC_ARENA_MAX", "OTHER_VAR"],
          },
        },
      },
      unitLines: [],
      dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=8 OTHER_VAR"],
      expectUnknownEdit: true,
    },
  ])(
    "evaluates missing MALLOC_ARENA_MAX repairability with $name",
    async ({ command, unitLines, dropInLines, expectUnknownEdit }) => {
      await writeUnit([...network, "KillMode=mixed", "TimeoutStopSec=330", ...unitLines]);
      const definitionPaths = [unitPath];
      if (dropInLines) {
        const dropInPath = `${unitPath}.d/override.conf`;
        await fs.mkdir(path.dirname(dropInPath), { recursive: true });
        await fs.writeFile(dropInPath, `[Service]\n${dropInLines.join("\n")}\n`);
        definitionPaths.push(dropInPath);
      }
      manager([
        "LoadState=loaded",
        ...network.slice(0, 2),
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=5min 30s",
      ]);
      const result = await audit(
        {
          ...command,
          sourcePath: unitPath,
          definitionPaths,
        },
        {
          env: env(),
          expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
        },
      );
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(!expectUnknownEdit);
      expect(
        (result.definitionDrift ?? []).some(
          (fact) => fact.kind === "outdated" && fact.key === "Environment.MALLOC_ARENA_MAX",
        ),
      ).toBe(!expectUnknownEdit);
      expect((result.definitionDrift ?? []).some((fact) => fact.kind === "unknown-edit")).toBe(
        expectUnknownEdit,
      );
      expect(result.preserveMissingMallocArenaMax).toBe(expectUnknownEdit ? true : undefined);
      if (expectUnknownEdit) {
        expect(result.ok).toBe(true);
        expect(result.definitionNotes).toHaveLength(1);
        expect(result.definitionNotes?.[0]).toMatch(
          /does not set MALLOC_ARENA_MAX \(planned value 2 on Linux\)/,
        );
        expect(result.definitionNotes?.[0]).toMatch(
          /leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present/i,
        );
        expect(result.definitionNotes?.[0]).toMatch(/MALLOC_ARENA_MAX=2/);
        expect(result.definitionNotes?.[0]).toMatch(/openclaw gateway install --force/);
      } else {
        expect(result.definitionNotes).toBeUndefined();
      }
    },
  );

  it("keeps missing MALLOC_ARENA_MAX diagnostic-only for MemoryMax=1G with custom planned value and profile", async () => {
    await writeUnit([...network, "KillMode=mixed", "TimeoutStopSec=330", "MemoryMax=1G"]);
    manager([
      "LoadState=loaded",
      ...network.slice(0, 2),
      "RestartUSec=5s",
      "KillMode=mixed",
      "TimeoutStopUSec=5min 30s",
    ]);
    const result = await audit(
      {
        sourcePath: unitPath,
        definitionPaths: [unitPath],
      },
      {
        env: { ...env(), OPENCLAW_PROFILE: "test" },
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "6" },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.definitionDrift).toContainEqual(
      expect.objectContaining({
        kind: "unknown-edit",
        key: "Service.MemoryMax",
        sourcePath: unitPath,
        message: "Custom systemd Service.MemoryMax; not changed.",
      }),
    );
    expect(result.definitionDrift).not.toContainEqual(
      expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
    );
    expect(result.definitionNotes).toEqual([
      expect.stringMatching(
        /planned value 6 on Linux.*leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present.*MALLOC_ARENA_MAX=6.*openclaw --profile test gateway install --force/,
      ),
    ]);
    expect(result.preserveMissingMallocArenaMax).toBe(true);
  });

  it.each([
    {
      name: "absent manager environment",
      managerEnv: [] as string[] | null,
      managerEnvExtra: undefined as { stdoutTruncatedBytes?: number } | undefined,
      expectNote:
        /planned value 2 on Linux.*leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present/,
    },
    {
      name: "inherited manager MALLOC_ARENA_MAX=8",
      managerEnv: ["MALLOC_ARENA_MAX=8"] as string[] | null,
      managerEnvExtra: undefined as { stdoutTruncatedBytes?: number } | undefined,
      expectNote: undefined as RegExp | undefined,
    },
    {
      name: "unavailable manager environment",
      managerEnv: null as string[] | null,
      managerEnvExtra: undefined as { stdoutTruncatedBytes?: number } | undefined,
      expectNote: /could not verify.*MALLOC_ARENA_MAX.*leave MALLOC_ARENA_MAX unchanged/i,
    },
    {
      name: "truncated manager environment",
      managerEnv: ["OTHER_VAR=1", "SYNTHETIC_MANAGER_SECRET=manager-secret-canary"] as
        | string[]
        | null,
      managerEnvExtra: { stdoutTruncatedBytes: 19 },
      expectNote: /could not verify.*MALLOC_ARENA_MAX.*leave MALLOC_ARENA_MAX unchanged/i,
    },
  ])(
    "preserves missing MALLOC_ARENA_MAX when MemoryMax=1G coexists with KillMode drift ($name)",
    async ({ managerEnv, managerEnvExtra, expectNote }) => {
      await writeUnit([...network, "KillMode=control-group", "TimeoutStopSec=330", "MemoryMax=1G"]);
      manager(
        [
          "LoadState=loaded",
          ...network.slice(0, 2),
          "RestartUSec=5s",
          "KillMode=control-group",
          "TimeoutStopUSec=5min 30s",
        ],
        managerEnv,
        managerEnvExtra,
      );
      const result = await audit(
        {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        },
        {
          env: env(),
          expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
        },
      );
      expect(hasIssue(result, codes.systemdKillModeControlGroup)).toBe(true);
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(false);
      expect(result.definitionDrift).toContainEqual(
        expect.objectContaining({
          kind: "unknown-edit",
          key: "Service.MemoryMax",
          sourcePath: unitPath,
        }),
      );
      expect(result.definitionDrift).toContainEqual(
        expect.objectContaining({ kind: "outdated", key: "Service.KillMode" }),
      );
      expect(result.definitionDrift).not.toContainEqual(
        expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
      );
      expect(result.preserveMissingMallocArenaMax).toBe(true);
      if (expectNote) {
        expect(result.definitionNotes).toHaveLength(1);
        expect(result.definitionNotes?.[0]).toMatch(expectNote);
      } else {
        expect(result.definitionNotes).toBeUndefined();
      }
      expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_MANAGER_SECRET|manager-secret-canary/);
    },
  );

  it.each([
    {
      name: "clean unit emits a single Environment.MALLOC_ARENA_MAX drift item",
      unitLines: [] as string[],
      managerEnv: [] as string[],
      expectCount: 1,
      expectPreserveMissing: undefined as true | undefined,
    },
    {
      name: "inherited MALLOC_ARENA_MAX emits zero Environment.MALLOC_ARENA_MAX drift items",
      unitLines: [] as string[],
      managerEnv: ["MALLOC_ARENA_MAX=8"],
      expectCount: 0,
      expectPreserveMissing: true as const,
    },
    {
      name: "custom MemoryMax=1G emits zero Environment.MALLOC_ARENA_MAX drift items",
      unitLines: ["MemoryMax=1G"],
      managerEnv: [] as string[],
      expectCount: 0,
      expectPreserveMissing: true as const,
    },
  ])(
    "keeps service-audit.ts as sole owner of Linux MALLOC_ARENA_MAX drift when expectedCommand manages it ($name)",
    async ({ unitLines, managerEnv, expectCount, expectPreserveMissing }) => {
      await writeUnit([...network, "KillMode=mixed", "TimeoutStopSec=330", ...unitLines]);
      manager(
        [
          "LoadState=loaded",
          ...network.slice(0, 2),
          "RestartUSec=5s",
          "KillMode=mixed",
          "TimeoutStopUSec=5min 30s",
        ],
        managerEnv,
      );
      const expectedEnvironment = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        MALLOC_ARENA_MAX: "4",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "MALLOC_ARENA_MAX",
      };
      const result = await audit(
        {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        },
        {
          env: env(),
          expectedCommand: {
            programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
            environment: expectedEnvironment,
          },
          expectedDurableEnvironment: expectedEnvironment,
        },
      );
      const allocatorDrift = (result.definitionDrift ?? []).filter(
        (fact) => fact.key === "Environment.MALLOC_ARENA_MAX",
      );
      expect(allocatorDrift).toHaveLength(expectCount);
      if (expectCount === 1) {
        expect(allocatorDrift[0]).toMatchObject({
          kind: "outdated",
          key: "Environment.MALLOC_ARENA_MAX",
          current: null,
          expected: "4",
        });
      }
      expect(result.preserveMissingMallocArenaMax).toBe(expectPreserveMissing);
    },
  );

  it.each([
    {
      name: "custom Unit.Description without plannedCommand",
      description: "My Custom Gateway",
      commandOverrides: {},
      withPlannedCommand: false,
      expectRepairable: false,
    },
    {
      name: "custom WorkingDirectory with plannedCommand",
      description: undefined,
      commandOverrides: { workingDirectory: "/srv/custom-gateway" },
      withPlannedCommand: true,
      expectRepairable: false,
    },
    {
      name: "custom ExecStart flag with plannedCommand",
      description: undefined,
      commandOverrides: {
        programArguments: ["/usr/bin/node", "--trace-warnings", "/app/dist/index.js", "gateway"],
      },
      withPlannedCommand: true,
      expectRepairable: false,
    },
    {
      name: "unpreserved base-unit Environment key with plannedCommand",
      description: undefined,
      commandOverrides: {
        environment: { PATH: "/usr/local/bin:/usr/bin:/bin", CUSTOM_FOO: "bar" },
      },
      withPlannedCommand: true,
      expectRepairable: false,
    },
    {
      name: "repairable embedded proxy env with plannedCommand still promotes MALLOC_ARENA_MAX",
      description: undefined,
      commandOverrides: {
        environment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HTTP_PROXY: "http://proxy.local:8080",
        },
      },
      withPlannedCommand: true,
      expectRepairable: true,
    },
    {
      name: "repairable embedded token with plannedCommand still promotes MALLOC_ARENA_MAX",
      description: undefined,
      commandOverrides: {
        environment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          OPENCLAW_GATEWAY_TOKEN: "embedded-token-fixture",
        },
      },
      withPlannedCommand: true,
      expectRepairable: true,
    },
    {
      name: "repairable embedded password with plannedCommand still promotes MALLOC_ARENA_MAX",
      description: undefined,
      commandOverrides: {
        environment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          OPENCLAW_GATEWAY_PASSWORD: "embedded-password-fixture",
        },
      },
      withPlannedCommand: true,
      expectRepairable: true,
    },
    {
      name: "repairable embedded token alongside unpreserved custom env still blocks MALLOC_ARENA_MAX",
      description: undefined,
      commandOverrides: {
        environment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          OPENCLAW_GATEWAY_TOKEN: "embedded-token-fixture",
          CUSTOM_FOO: "bar",
        },
      },
      withPlannedCommand: true,
      expectRepairable: false,
      expectOk: false,
    },
  ])(
    "evaluates rewrite-only custom edits before promoting Linux MALLOC_ARENA_MAX ($name)",
    async ({
      description,
      commandOverrides,
      withPlannedCommand,
      expectRepairable,
      expectOk = true,
    }) => {
      const unitLines = [...network, "KillMode=mixed", "TimeoutStopSec=330"];
      await writeUnit(unitLines);
      if (description) {
        const current = await fs.readFile(unitPath, "utf8");
        await fs.writeFile(
          unitPath,
          current.replace("[Unit]\n", `[Unit]\nDescription=${description}\n`),
        );
      }
      manager([
        "LoadState=loaded",
        ...network.slice(0, 2),
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=5min 30s",
      ]);
      const plannedCommand = {
        programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
        environment: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          MALLOC_ARENA_MAX: "2",
        },
      };
      const result = await audit(
        {
          programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
          ...commandOverrides,
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        },
        {
          env: env(),
          expectedDurableEnvironment: plannedCommand.environment,
          ...(withPlannedCommand ? { plannedCommand } : {}),
        },
      );
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(expectRepairable);
      expect(
        (result.definitionDrift ?? []).some(
          (fact) => fact.kind === "outdated" && fact.key === "Environment.MALLOC_ARENA_MAX",
        ),
      ).toBe(expectRepairable);
      expect(result.preserveMissingMallocArenaMax).toBe(expectRepairable ? undefined : true);
      if (expectRepairable) {
        expect(result.definitionNotes).toBeUndefined();
      } else {
        expect(result.ok).toBe(expectOk);
        expect(result.definitionNotes).toHaveLength(1);
        expect(result.definitionNotes?.[0]).toMatch(
          /leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present/i,
        );
      }
    },
  );

  it("keeps missing MALLOC_ARENA_MAX repairable when only preserved systemd policy differs", async () => {
    await writeUnit([...network, "KillMode=mixed", "TimeoutStopSec=600"]);
    manager([
      "LoadState=loaded",
      ...network.slice(0, 2),
      "RestartUSec=5s",
      "KillMode=mixed",
      "TimeoutStopUSec=10min",
    ]);
    const result = await audit(
      {
        sourcePath: unitPath,
        definitionPaths: [unitPath],
      },
      {
        env: env(),
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
      },
    );
    expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(true);
    expect(result.definitionDrift).toContainEqual(
      expect.objectContaining({ kind: "preserved", key: "Service.TimeoutStopSec" }),
    );
    expect(result.definitionDrift).toContainEqual(
      expect.objectContaining({ kind: "outdated", key: "Environment.MALLOC_ARENA_MAX" }),
    );
    expect(result.definitionNotes).toBeUndefined();
  });

  it.each([
    {
      name: "system-owned unit with UnsetEnvironment",
      command: (systemUnit: string) => ({
        sourcePath: systemUnit,
        definitionPaths: [systemUnit],
        mallocArenaMaxUnset: "any" as const,
      }),
      expectUnmanaged: true,
    },
    {
      name: "system-owned unit without MALLOC_ARENA_MAX",
      command: (systemUnit: string) => ({
        sourcePath: systemUnit,
        definitionPaths: [systemUnit],
      }),
      expectUnmanaged: true,
    },
    {
      name: "incomplete inspection (reloadPending)",
      command: () => ({
        sourcePath: unitPath,
        definitionPaths: [unitPath],
        reloadPending: true as const,
      }),
      expectUnmanaged: false,
    },
    {
      name: "incomplete inspection (missing definitionPaths)",
      command: () => ({
        sourcePath: unitPath,
      }),
      expectUnmanaged: false,
    },
    {
      name: "incomplete inspection (unverified EnvironmentFile state)",
      command: () => ({
        sourcePath: unitPath,
        definitionPaths: [unitPath],
        stateIdentityUnverified: true as const,
      }),
      expectUnmanaged: false,
    },
  ])(
    "does not emit managed MALLOC_ARENA_MAX reinstall advice for $name",
    async ({ command, expectUnmanaged }) => {
      await drainingUnit();
      manager([
        "LoadState=loaded",
        ...network.slice(0, 2),
        "RestartUSec=5s",
        "KillMode=mixed",
        "TimeoutStopUSec=5min 30s",
      ]);
      const systemUnit = "/etc/systemd/system/openclaw-gateway.service";
      const result = await audit(command(systemUnit), {
        env: env(),
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
      });
      expect(result.definitionUnmanaged).toBe(expectUnmanaged ? true : undefined);
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(false);
      expect(result.definitionDrift ?? []).not.toContainEqual(
        expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
      );
    },
  );

  it.each([
    {
      name: "inherited value without unit unset",
      managerEnv: ["MALLOC_ARENA_MAX=8", "SYNTHETIC_MANAGER_SECRET=manager-secret-canary"],
      command: {},
      expectMissing: false,
      expectPreserveMissing: true,
    },
    {
      name: "inherited empty value without unit unset",
      managerEnv: ["MALLOC_ARENA_MAX="],
      command: {},
      expectMissing: false,
      expectPreserveMissing: true,
    },
    {
      name: "ANSI-C quoted inherited value with non-matching UnsetEnvironment",
      managerEnv: ["MALLOC_ARENA_MAX=$'8 '"],
      command: { mallocArenaMaxUnset: ["4"] },
      expectMissing: false,
      expectPreserveMissing: true,
    },
    {
      name: "two-character dollar-quote inherited value cleared only by literal match",
      managerEnv: ["MALLOC_ARENA_MAX=$'"],
      command: { mallocArenaMaxUnset: ["$'"] },
      expectMissing: true,
    },
    {
      name: "inherited value cleared by matching UnsetEnvironment",
      managerEnv: ["MALLOC_ARENA_MAX=8"],
      command: { mallocArenaMaxUnset: ["8"] },
      expectMissing: true,
    },
    {
      name: "inherited empty value cleared by matching UnsetEnvironment",
      managerEnv: ["MALLOC_ARENA_MAX="],
      command: { mallocArenaMaxUnset: [""] },
      expectMissing: true,
    },
    {
      name: "unavailable user manager environment leaves allocator intact with warning",
      managerEnv: null,
      command: {},
      expectMissing: false,
      expectPreserveMissing: true,
      expectUnverifiedDiagnostic: true,
    },
    {
      name: "truncated user manager environment leaves allocator intact with warning",
      managerEnv: ["OTHER_VAR=1", "SYNTHETIC_MANAGER_SECRET=manager-secret-canary"],
      managerEnvExtra: { stdoutTruncatedBytes: 19 },
      command: {},
      expectMissing: false,
      expectPreserveMissing: true,
      expectUnverifiedDiagnostic: true,
    },
  ])(
    "evaluates systemd user manager inherited MALLOC_ARENA_MAX ($name)",
    async ({
      managerEnv,
      managerEnvExtra,
      command,
      expectMissing,
      expectPreserveMissing = false,
      expectUnverifiedDiagnostic = false,
    }) => {
      await drainingUnit();
      manager(
        [
          "LoadState=loaded",
          ...network.slice(0, 2),
          "RestartUSec=5s",
          "KillMode=mixed",
          "TimeoutStopUSec=5min 30s",
        ],
        managerEnv,
        managerEnvExtra,
      );
      const result = await audit(
        {
          ...command,
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        },
        {
          env: env(),
          expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
        },
      );
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(expectMissing);
      expect(
        (result.definitionDrift ?? []).some((fact) => fact.key === "Environment.MALLOC_ARENA_MAX"),
      ).toBe(expectMissing);
      expect(result.definitionDriftError).toBeUndefined();
      expect(result.preserveMissingMallocArenaMax).toBe(expectPreserveMissing ? true : undefined);
      if (expectUnverifiedDiagnostic) {
        expect(result.definitionNotes).toHaveLength(1);
        expect(result.definitionNotes?.[0]).toMatch(/could not verify.*MALLOC_ARENA_MAX/i);
        expect(result.definitionNotes?.[0]).toMatch(/leave MALLOC_ARENA_MAX unchanged/i);
        expect(result.definitionNotes?.[0]).toMatch(/user manager environment/i);
        expect(result.definitionNotes?.[0]).toMatch(/running Gateway/i);
        expect(result.definitionNotes?.[0]).not.toMatch(/OTHER_VAR/);
      } else {
        expect(result.definitionNotes).toBeUndefined();
      }
      expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_MANAGER_SECRET|manager-secret-canary/);
    },
  );

  it.each([
    {
      name: "preserves KillMode unattended repair when user manager environment is unavailable",
      managerEnv: null,
      expectUnverifiedDiagnostic: true,
    },
    {
      name: "preserves KillMode unattended repair when user manager environment is truncated",
      managerEnv: ["OTHER_VAR=1", "SYNTHETIC_MANAGER_SECRET=manager-secret-canary"],
      managerEnvExtra: { stdoutTruncatedBytes: 19 },
      expectUnverifiedDiagnostic: true,
    },
    {
      name: "preserves KillMode unattended repair and inherited MALLOC_ARENA_MAX=8",
      managerEnv: ["MALLOC_ARENA_MAX=8", "SYNTHETIC_MANAGER_SECRET=manager-secret-canary"],
      expectUnverifiedDiagnostic: false,
    },
  ])("$name", async ({ managerEnv, managerEnvExtra, expectUnverifiedDiagnostic }) => {
    await writeUnit([...network, "KillMode=control-group", "TimeoutStopSec=330"]);
    manager(
      [
        "LoadState=loaded",
        ...network.slice(0, 2),
        "RestartUSec=5s",
        "KillMode=control-group",
        "TimeoutStopUSec=5min 30s",
      ],
      managerEnv,
      managerEnvExtra,
    );
    const result = await audit(
      {
        sourcePath: unitPath,
        definitionPaths: [unitPath],
      },
      {
        env: env(),
        expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
      },
    );
    expect(hasIssue(result, codes.systemdKillModeControlGroup)).toBe(true);
    expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(false);
    expect(result.definitionDrift).toContainEqual(
      expect.objectContaining({ kind: "outdated", key: "Service.KillMode" }),
    );
    expect(result.definitionDrift).not.toContainEqual(
      expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
    );
    expect(result.definitionDrift?.some((fact) => fact.kind === "unknown-edit")).toBe(false);
    expect(result.definitionDriftError).toBeUndefined();
    expect(result.preserveMissingMallocArenaMax).toBe(true);
    if (expectUnverifiedDiagnostic) {
      expect(result.definitionNotes).toHaveLength(1);
      expect(result.definitionNotes?.[0]).toMatch(/could not verify.*MALLOC_ARENA_MAX/i);
      expect(result.definitionNotes?.[0]).toMatch(/leave MALLOC_ARENA_MAX unchanged/i);
      expect(result.definitionNotes?.[0]).toMatch(/user manager environment/i);
      expect(result.definitionNotes?.[0]).toMatch(/running Gateway/i);
    } else {
      expect(result.definitionNotes).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_MANAGER_SECRET|manager-secret-canary/);
    expect(
      execSystemctlUserMock.mock.calls.filter(([, args]) => args[0] === "show-environment"),
    ).toHaveLength(1);
  });

  it.each([
    {
      name: "blocks KillMode rewrite when manager MALLOC_ARENA_MAX=8 survives drop-in UnsetEnvironment=MALLOC_ARENA_MAX=6",
      managerEnv: ["MALLOC_ARENA_MAX=8"],
      dropInLine: "UnsetEnvironment=MALLOC_ARENA_MAX=6",
      mallocArenaMaxUnset: ["6"] as const,
      expectMissing: false,
      expectUnknownEdit: true,
    },
    {
      name: "blocks KillMode rewrite when user manager environment is unavailable with drop-in UnsetEnvironment=MALLOC_ARENA_MAX=6",
      managerEnv: null,
      dropInLine: "UnsetEnvironment=MALLOC_ARENA_MAX=6",
      mallocArenaMaxUnset: ["6"] as const,
      expectMissing: false,
      expectUnknownEdit: true,
      expectUnverifiedDiagnostic: true,
    },
    {
      name: "blocks KillMode rewrite when user manager environment is truncated with drop-in UnsetEnvironment=MALLOC_ARENA_MAX=6",
      managerEnv: ["OTHER_VAR=1", "SYNTHETIC_MANAGER_SECRET=manager-secret-canary"],
      managerEnvExtra: { stdoutTruncatedBytes: 19 },
      dropInLine: "UnsetEnvironment=MALLOC_ARENA_MAX=6",
      mallocArenaMaxUnset: ["6"] as const,
      expectMissing: false,
      expectUnknownEdit: true,
      expectUnverifiedDiagnostic: true,
    },
    {
      name: "allows KillMode and allocator repair when drop-in UnsetEnvironment=MALLOC_ARENA_MAX=8 clears manager MALLOC_ARENA_MAX=8",
      managerEnv: ["MALLOC_ARENA_MAX=8"],
      dropInLine: "UnsetEnvironment=MALLOC_ARENA_MAX=8",
      mallocArenaMaxUnset: ["8"] as const,
      expectMissing: true,
      expectUnknownEdit: false,
    },
    {
      name: "blocks KillMode rewrite when drop-in UnsetEnvironment=MALLOC_ARENA_MAX opts out of allocator repair",
      managerEnv: [],
      dropInLine: "UnsetEnvironment=MALLOC_ARENA_MAX",
      mallocArenaMaxUnset: "any" as const,
      expectMissing: false,
      expectUnknownEdit: true,
    },
  ])(
    "$name",
    async ({
      managerEnv,
      managerEnvExtra,
      dropInLine,
      mallocArenaMaxUnset,
      expectMissing,
      expectUnknownEdit,
      expectUnverifiedDiagnostic = false,
    }) => {
      await writeUnit([...network, "KillMode=control-group", "TimeoutStopSec=330"]);
      const dropInPath = `${unitPath}.d/override.conf`;
      await fs.mkdir(path.dirname(dropInPath), { recursive: true });
      await fs.writeFile(dropInPath, `[Service]\n${dropInLine}\n`);
      manager(
        [
          "LoadState=loaded",
          ...network.slice(0, 2),
          "RestartUSec=5s",
          "KillMode=control-group",
          "TimeoutStopUSec=5min 30s",
        ],
        managerEnv,
        managerEnvExtra,
      );
      const result = await audit(
        {
          mallocArenaMaxUnset: mallocArenaMaxUnset === "any" ? "any" : [...mallocArenaMaxUnset],
          managedDefinition: {
            programArguments: ["/usr/bin/node", "/app/dist/index.js", "gateway"],
            environment: { PATH: "/usr/local/bin:/usr/bin:/bin" },
          },
          managedOverrides: {
            environment: { keys: ["MALLOC_ARENA_MAX"], unsetOnlyKeys: ["MALLOC_ARENA_MAX"] },
          },
          sourcePath: unitPath,
          definitionPaths: [unitPath, dropInPath],
        },
        {
          env: env(),
          expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
        },
      );
      expect(hasIssue(result, codes.systemdKillModeControlGroup)).toBe(true);
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(expectMissing);
      expect(
        (result.definitionDrift ?? []).some(
          (fact) => fact.kind === "unknown-edit" && fact.key === "Service.UnsetEnvironment",
        ),
      ).toBe(expectUnknownEdit);
      expect(
        (result.definitionDrift ?? []).some(
          (fact) => fact.kind === "outdated" && fact.key === "Service.KillMode",
        ),
      ).toBe(true);
      expect(result.definitionDriftError).toBeUndefined();
      expect(result.preserveMissingMallocArenaMax).toBe(expectMissing ? undefined : true);
      if (expectUnverifiedDiagnostic) {
        expect(result.definitionNotes).toHaveLength(1);
        expect(result.definitionNotes?.[0]).toMatch(/could not verify.*MALLOC_ARENA_MAX/i);
        expect(result.definitionNotes?.[0]).toMatch(/leave MALLOC_ARENA_MAX unchanged/i);
        expect(result.definitionNotes?.[0]).toMatch(/user manager environment/i);
        expect(result.definitionNotes?.[0]).toMatch(/running Gateway/i);
        expect(result.definitionNotes?.[0]).not.toMatch(/OTHER_VAR/);
      } else {
        expect(result.definitionNotes).toBeUndefined();
      }
      expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_MANAGER_SECRET|manager-secret-canary/);
      if (expectMissing || expectUnverifiedDiagnostic) {
        expect(
          execSystemctlUserMock.mock.calls.filter(([, args]) => args[0] === "show-environment"),
        ).toHaveLength(1);
      }
    },
  );

  it.each(["darwin", "win32"] as const)(
    "does not report MALLOC_ARENA_MAX on non-Linux platform %s",
    async (platform) => {
      const result = await audit(
        {},
        {
          platform,
          expectedDurableEnvironment: { MALLOC_ARENA_MAX: "2" },
        },
      );
      expect(hasIssue(result, codes.gatewayMallocArenaMaxMissing)).toBe(false);
      expect(result.definitionDrift ?? []).not.toContainEqual(
        expect.objectContaining({ key: "Environment.MALLOC_ARENA_MAX" }),
      );
    },
  );
});

describe("managed service environment drift", () => {
  it.each([
    ["changed value", "new-value", true, {}],
    ["removed value", undefined, true, {}],
    ["exact whitespace", "old-value ", true, {}],
    ["matching value", "old-value", false, {}],
    ["generated file snapshot", "new-value", true, { source: "file" }],
    ["non-durable SecretRef", undefined, false, { secretRef: true }],
    ["durable SecretRef", "new-value", true, { secretRef: true }],
    ["dynamic systemd value", "new-value", false, { systemd: true }],
    ["unrecorded file value", "new-value", false, { source: "file", unrecorded: true }],
  ] as const)("%s", (_name, durable, drift, options) => {
    const scenario: {
      source?: "file";
      secretRef?: boolean;
      systemd?: boolean;
      unrecorded?: boolean;
    } = options;
    const result = checkManagedServiceEnvDrift({
      command: {
        programArguments: [],
        environment: {
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: scenario.unrecorded ? "" : "TAVILY_API_KEY",
          tavily_api_key: "old-value",
          ...(scenario.systemd ? { OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service" } : {}),
        },
        environmentValueSources: scenario.source ? { TAVILY_API_KEY: scenario.source } : undefined,
      },
      durableEnvironment: { TAVILY_API_KEY: durable },
      secretRefKeys: scenario.secretRef ? ["tavily_api_key"] : [],
      platform: scenario.systemd ? "linux" : "darwin",
    });
    expect(result?.environmentKeys ?? []).toEqual(drift ? ["TAVILY_API_KEY"] : []);
    expect(JSON.stringify(result)).not.toMatch(/old-value|new-value/);
  });

  it("reports only portable managed names and leaves token drift to its owner", async () => {
    const result = await audit(
      {
        environment: {
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS:
            "TAVILY_API_KEY,OPENCLAW_GATEWAY_TOKEN,OPENCLAW_SERVICE_VERSION,bad\\nkey",
          TAVILY_API_KEY: "old-value",
          OPENCLAW_GATEWAY_TOKEN: "old-token",
          OPENCLAW_SERVICE_VERSION: "old-version",
          "bad\nkey": "old-value",
        },
      },
      {
        platform: "darwin",
        expectedDurableEnvironment: {
          TAVILY_API_KEY: "new-value",
          OPENCLAW_GATEWAY_TOKEN: "new-token",
          OPENCLAW_SERVICE_VERSION: "new-version",
        },
      },
    );
    expectIssue(result, codes.gatewayEnvDrift, {
      environmentKeys: ["TAVILY_API_KEY"],
      detail: "drifted keys: TAVILY_API_KEY",
      level: "recommended",
    });
    expect(JSON.stringify(result.issues)).not.toMatch(/old-value|new-value|old-token|new-token/);
  });
});

describe("auditGatewayServiceConfig node version inspection", () => {
  it("keeps other findings when a version directory is unreadable", async () => {
    const home = tempDirs.make("openclaw-node-inspect-");
    const versionDir = path.join(home, ".nvm/versions/node/v24.16.0");
    const nodePath = path.join(home, ".nvm/versions/node/v24.22.1/bin/node");
    const entrypointPath = path.join(versionDir, "lib/node_modules/openclaw/dist/index.js");
    await fs.mkdir(path.dirname(nodePath), { recursive: true });
    await fs.writeFile(nodePath, "");
    await fs.mkdir(versionDir, { recursive: true });
    const stat = fs.stat.bind(fs);
    const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
      if (args[0] === entrypointPath) {
        throw Object.assign(new Error("EACCES: fixture version directory is unreadable"), {
          code: "EACCES",
        });
      }
      return stat(...args);
    });
    try {
      const result = await audit(
        {
          programArguments: [nodePath, entrypointPath, "gateway", "--port", "18789"],
          environment: {},
        },
        { platform: "aix" },
      );
      expect(result.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining([codes.gatewayPathMissing, codes.gatewayNodeVersionInspectFailed]),
      );
      expect(
        result.issues.find((issue) => issue.code === codes.gatewayNodeVersionInspectFailed)
          ?.message,
      ).toContain("EACCES");
    } finally {
      statSpy.mockRestore();
    }
  });
});
