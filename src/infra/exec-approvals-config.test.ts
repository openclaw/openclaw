import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveStateDir } from "../config/state-dir.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import {
  parseLegacyExecApprovals,
  parsePersistedExecApprovals,
  resolveExecApprovalsDisplayPath,
  resolveExecApprovalsPath,
  resolveExecApprovalsSocketPath,
  tryParsePersistedExecApprovals,
} from "./exec-approvals-config.js";
import {
  assertNoPendingLegacyExecApprovals,
  ExecApprovalsMigrationRequiredError,
  resetExecApprovalsMigrationGateForTest,
} from "./exec-approvals-migration-gate.js";
import { saveExecApprovals } from "./exec-approvals-store.test-support.js";
import { makeExecApprovalsTempDir } from "./exec-approvals-test-helpers.js";
import {
  normalizeExecApprovals,
  resolveExecApprovalsLocked,
  resolveExecApprovalsFromFile,
  type ExecApprovalsAgent,
  type ExecApprovalsFile,
} from "./exec-approvals.js";

describe("exec approvals state directory", () => {
  const pathTestHome = path.resolve("exec-approvals-home");
  const legacyPolicy = '{"version":1,"agents":{}}';

  afterEach(resetExecApprovalsMigrationGateForTest);

  it("uses an environment-only profile for legacy file, socket, and display paths", () => {
    const env = { HOME: pathTestHome, OPENCLAW_PROFILE: "work" };
    const expectedRoot = path.join(pathTestHome, ".openclaw-work");

    expect(resolveStateDir(env)).toBe(expectedRoot);
    expect(resolveExecApprovalsPath(env)).toBe(path.join(expectedRoot, "exec-approvals.json"));
    expect(resolveExecApprovalsSocketPath(env)).toBe(
      path.join(expectedRoot, "exec-approvals.sock"),
    );
    expect(resolveExecApprovalsDisplayPath(env)).toBe(
      `~/.openclaw-work/${path.join("state", "openclaw.sqlite#exec_approvals_config")}`,
    );
  });

  it("ignores pending legacy approvals in the default root for a named profile", () => {
    const home = makeExecApprovalsTempDir();
    const env = { HOME: home, OPENCLAW_PROFILE: "work" };
    const stateDir = path.join(home, ".openclaw");
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, "exec-approvals.json"), legacyPolicy);

    expect(() => assertNoPendingLegacyExecApprovals({ env })).not.toThrow();
  });

  it("blocks pending legacy approvals in the named profile and names its directory", () => {
    const home = makeExecApprovalsTempDir();
    const env = { HOME: home, OPENCLAW_PROFILE: "work" };
    const stateDir = path.join(home, ".openclaw-work");
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, "exec-approvals.json"), legacyPolicy);

    expect(() => assertNoPendingLegacyExecApprovals({ env })).toThrow(
      expect.objectContaining({
        constructor: ExecApprovalsMigrationRequiredError,
        message: expect.stringContaining(`with OPENCLAW_STATE_DIR set to ${stateDir}`),
      }),
    );
  });

  it("prefers OPENCLAW_STATE_DIR over the profile", () => {
    const stateDir = path.join(pathTestHome, "custom-state");
    const env = {
      HOME: pathTestHome,
      OPENCLAW_PROFILE: "work",
      OPENCLAW_STATE_DIR: stateDir,
    };

    expect(resolveExecApprovalsPath(env)).toBe(path.join(stateDir, "exec-approvals.json"));
    expect(resolveExecApprovalsSocketPath(env)).toBe(path.join(stateDir, "exec-approvals.sock"));
    expect(resolveExecApprovalsDisplayPath(env)).toBe(
      path.join(stateDir, "state", "openclaw.sqlite#exec_approvals_config"),
    );
  });

  it.each([
    { name: "only HOME", overrides: {} },
    { name: "the default profile", overrides: { OPENCLAW_PROFILE: "default" } },
    { name: "an invalid profile", overrides: { OPENCLAW_PROFILE: "../invalid" } },
  ])("uses the default exec approvals paths with $name", ({ overrides }) => {
    const env: NodeJS.ProcessEnv = { HOME: pathTestHome, ...overrides };
    const expectedRoot = path.join(pathTestHome, ".openclaw");

    expect(resolveExecApprovalsPath(env)).toBe(path.join(expectedRoot, "exec-approvals.json"));
    expect(resolveExecApprovalsSocketPath(env)).toBe(
      path.join(expectedRoot, "exec-approvals.sock"),
    );
    expect(resolveExecApprovalsDisplayPath(env)).toBe(
      `~/.openclaw/${path.join("state", "openclaw.sqlite#exec_approvals_config")}`,
    );
  });

  it("displays the absolute exec approvals path with OPENCLAW_HOME", () => {
    const env = { HOME: pathTestHome, OPENCLAW_HOME: path.join(pathTestHome, "custom-home") };
    const expectedRoot = path.join(env.OPENCLAW_HOME, ".openclaw");

    expect(resolveExecApprovalsPath(env)).toBe(path.join(expectedRoot, "exec-approvals.json"));
    expect(resolveExecApprovalsSocketPath(env)).toBe(
      path.join(expectedRoot, "exec-approvals.sock"),
    );
    expect(resolveExecApprovalsDisplayPath(env)).toBe(
      path.join(expectedRoot, "state", "openclaw.sqlite#exec_approvals_config"),
    );
  });

  it("keeps the bare Doctor instruction for the default root", () => {
    const home = makeExecApprovalsTempDir();
    const env = { HOME: home };
    const stateDir = path.join(home, ".openclaw");
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(stateDir, "exec-approvals.json"), legacyPolicy);

    expect(() => assertNoPendingLegacyExecApprovals({ env })).toThrow(
      /Run `openclaw doctor --fix` before using exec approvals\.$/,
    );
  });
});

describe("exec approvals config", () => {
  function parseLegacy(agents: unknown) {
    const parsed = parseLegacyExecApprovals(JSON.stringify({ version: 1, agents }));
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    return parsed.value;
  }

  it("merges wildcard allowlist entries with agent entries", async () => {
    const dir = makeExecApprovalsTempDir();
    const prevOpenClawHome = process.env.OPENCLAW_HOME;

    try {
      process.env.OPENCLAW_HOME = dir;
      saveExecApprovals({
        version: 1,
        agents: {
          "*": { allowlist: [{ pattern: "/bin/hostname" }] },
          main: { allowlist: [{ pattern: "/usr/bin/uname" }] },
        },
      });

      const resolved = await resolveExecApprovalsLocked("main");
      expect(resolved.allowlist.map((entry) => entry.pattern)).toEqual([
        "/bin/hostname",
        "/usr/bin/uname",
      ]);
    } finally {
      closeOpenClawStateDatabaseForTest();
      if (prevOpenClawHome === undefined) {
        delete process.env.OPENCLAW_HOME;
      } else {
        process.env.OPENCLAW_HOME = prevOpenClawHome;
      }
    }
  });
  it.each([false, true])("migrates default agent entries with main present=%s", (hasMain) => {
    const file: ExecApprovalsFile = {
      version: 1,
      agents: {
        ...(hasMain
          ? { main: { ask: "always" as const, allowlist: [{ pattern: "/bin/main" }] } }
          : {}),
        default: {
          ...(hasMain ? { ask: "off" as const } : {}),
          allowlist: [{ pattern: "/bin/legacy" }],
        },
      },
    };
    const resolved = resolveExecApprovalsFromFile({ file, agentId: "main" });
    const patterns = hasMain ? ["/bin/main", "/bin/legacy"] : ["/bin/legacy"];
    expect(resolved.agent.ask).toBe(hasMain ? "always" : "off");
    expect(resolved.allowlist.map((entry) => entry.pattern)).toEqual(patterns);
    expect(resolved.file.agents?.main?.allowlist?.map((entry) => entry.pattern)).toEqual(patterns);
    expect(resolved.file.agents?.default).toBeUndefined();
  });

  it.each([false, true])(
    "honors migrated legacy default policy fields for main with main allowlist present=%s",
    (hasMain) => {
      const file: ExecApprovalsFile = {
        version: 1,
        agents: {
          ...(hasMain ? { main: { allowlist: [{ pattern: "/bin/main" }] } } : {}),
          default: { security: "deny", ask: "always", askFallback: "deny" },
        },
      };
      const resolved = resolveExecApprovalsFromFile({ file, agentId: "main" });
      expect(resolved.agent).toMatchObject({
        security: "deny",
        ask: "always",
        askFallback: "deny",
      });
      expect(resolved.agentSources).toEqual({
        security: "agents.main.security",
        ask: "agents.main.ask",
        askFallback: "agents.main.askFallback",
      });
    },
  );

  it("keeps wildcard policy when agentId is omitted and legacy default is present", () => {
    const resolved = resolveExecApprovalsFromFile({
      file: {
        version: 1,
        agents: {
          "*": { security: "deny", ask: "always", askFallback: "deny" },
          default: { security: "allowlist", ask: "on-miss", askFallback: "allowlist" },
        },
      },
    });
    expect(resolved.agent).toMatchObject({ security: "deny", ask: "always", askFallback: "deny" });
    expect(resolved.agentSources).toEqual({
      security: "agents.*.security",
      ask: "agents.*.ask",
      askFallback: "agents.*.askFallback",
    });
  });

  it("blocks wildcard fallback for main when legacy default has invalid policy fields", () => {
    const file = {
      version: 1,
      defaults: { security: "deny", ask: "on-miss", askFallback: "deny" },
      agents: {
        "*": { security: "full", ask: "off", askFallback: "full" },
        default: { security: "bogus", ask: "Always", askFallback: "nope" },
      },
    } as unknown as ExecApprovalsFile;
    const resolved = resolveExecApprovalsFromFile({ file, agentId: "main" });
    expect(resolved.agent).toMatchObject({ security: "deny", ask: "on-miss", askFallback: "deny" });
    expect(resolved.agentSources).toEqual({
      security: "defaults.security",
      ask: "defaults.ask",
      askFallback: "defaults.askFallback",
    });
  });

  it("retains MCP grants when merging legacy default and canonical main policy", () => {
    const grant = {
      server: "project.docs",
      tool: "write_note",
      source: "allow-always",
      addedAt: 123,
    };
    const parsed = parseLegacy({ main: { mcpTools: [grant] }, default: { ask: "off" } });
    expect(parsed.agents?.main).toMatchObject({ mcpTools: [grant], ask: "off" });
    expect(parsed.agents?.default).toBeUndefined();
  });

  it("keeps legacy string allowlist entries while normalizing them", () => {
    const parsed = parseLegacy({
      main: { allowlist: ["  ls  ", { pattern: "cat", source: "legacy" }] },
    });
    expect(parsed.agents?.main?.allowlist).toMatchObject([
      { pattern: "ls" },
      { pattern: "cat", source: undefined },
    ]);
  });

  it.each([
    ...[
      { server: "", tool: "write_note", source: "allow-always", addedAt: 123 },
      { server: "project.docs", tool: "", source: "allow-always", addedAt: 123 },
      { server: "project.docs", tool: "write_note", source: "other", addedAt: 123 },
      { server: "project.docs", tool: "write_note", source: "allow-always", addedAt: -1 },
    ].map((grant, index) => ({
      name: `MCP grant ${index}`,
      value: { version: 1, agents: { main: { mcpTools: [grant] } } },
    })),
    { name: "version", value: { version: 3 } },
    { name: "socket token", value: { version: 1, socket: { token: 42 } } },
    { name: "policy enum", value: { version: 1, defaults: { security: "none" } } },
    ...["lastUsedAt", "lastUsedCommand"].map((field) => ({
      name: `null ${field}`,
      value: {
        version: 1,
        agents: { main: { allowlist: [{ id: "entry", pattern: "ls", [field]: null }] } },
      },
    })),
    {
      name: "allowlist metadata",
      value: {
        version: 1,
        agents: { main: { allowlist: [{ id: "entry", pattern: "ls", lastUsedAt: "now" }] } },
      },
    },
  ])("rejects invalid persisted $name", ({ value }) => {
    expect(tryParsePersistedExecApprovals(JSON.stringify(value))).toBeNull();
  });
  function resolvePolicy(
    runner: ExecApprovalsAgent,
    defaults: ExecApprovalsAgent,
    wildcard: ExecApprovalsAgent,
  ) {
    return resolveExecApprovalsFromFile({
      file: { version: 1, defaults, agents: { "*": wildcard, runner } },
      agentId: "runner",
      overrides: { security: "full", ask: "off", askFallback: "full" },
    });
  }

  it.each([false, true])("resolves invalid agent fields with null=%s", (isNull) => {
    const expected: ExecApprovalsAgent = {
      security: "deny",
      ask: isNull ? "always" : "on-miss",
      askFallback: "deny",
    };
    const other: ExecApprovalsAgent = {
      security: "full",
      ask: isNull ? "off" : "always",
      askFallback: "full",
    };
    const resolved = resolvePolicy(
      {
        security: isNull ? null : "foo",
        ask: isNull ? null : "Always",
        askFallback: isNull ? null : "bar",
      } as unknown as ExecApprovalsAgent,
      isNull ? other : expected,
      isNull ? expected : other,
    );
    expect(resolved.agent).toMatchObject(expected);
    const source = isNull ? "agents.*" : "defaults";
    expect(resolved.agentSources).toEqual({
      security: `${source}.security`,
      ask: `${source}.ask`,
      askFallback: `${source}.askFallback`,
    });
  });

  it.each([
    ["mixed entries", ["ls", { pattern: "/usr/bin/cat" }, "echo"], ["ls", "/usr/bin/cat", "echo"]],
    ["empty strings dropped", ["", "  ", "ls"], ["ls"]],
    [
      "malformed objects dropped",
      [{ pattern: "/usr/bin/ls" }, {}, { pattern: 123 }, { pattern: "   " }, "echo"],
      ["/usr/bin/ls", "echo"],
    ],
    ["non-array dropped", "ls", undefined],
  ] satisfies Array<[string, unknown, string[] | undefined]>)(
    "%s",
    (_, allowlist, expectedPatterns) => {
      const file = {
        version: 1,
        agents: { main: { allowlist } as ExecApprovalsAgent },
      } satisfies ExecApprovalsFile;
      const entries = normalizeExecApprovals(file).agents?.main?.allowlist;
      expect(entries?.map((entry) => entry.pattern)).toEqual(expectedPatterns);
      if (entries) {
        for (const entry of entries) {
          expect(entry).not.toHaveProperty("0");
        }
      }
    },
  );

  it("resolves to built-in defaults when invalid values are stripped", () => {
    const file = {
      version: 1,
      defaults: { security: "none", ask: "never" },
      agents: {
        "*": { security: "none", ask: "off" },
      },
    } as unknown as ExecApprovalsFile;
    const resolved = resolveExecApprovalsFromFile({ file, agentId: "main" });
    expect(resolved).toMatchObject({
      defaults: { security: "full", ask: "off" },
      agent: { security: "full", ask: "off" },
    });
  });

  it("strips non-string policy values (e.g. numbers, booleans) without throwing", () => {
    const file = {
      version: 1,
      defaults: { security: 1, ask: true, askFallback: ["deny"] },
      agents: {
        main: { security: 42, ask: false },
      },
    } as unknown as ExecApprovalsFile;
    const normalized = normalizeExecApprovals(file);
    expect(normalized).toMatchObject({
      defaults: { security: undefined, ask: undefined, askFallback: undefined },
      agents: { main: { security: undefined, ask: undefined } },
    });
  });
});

describe("versioned exec command rules", () => {
  it("admits command exceptions without silently discarding their policy", () => {
    const policy = {
      version: 2,
      commandRules: [
        {
          id: "mail-send",
          pattern: "/usr/local/bin/gog",
          argvPrefix: ["gmail", "send"],
          action: "require-human-approval",
        },
      ],
    };
    const parsed = parsePersistedExecApprovals(JSON.stringify(policy));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(normalizeExecApprovals(parsed.value)).toMatchObject(policy);
    }
  });
});

it.each([
  { version: 1, commandRules: [{ id: "rule", pattern: "tool", action: "deny" }] },
  { version: 2, commandRules: [{ id: "rule", pattern: "tool", action: "allow" }] },
  { version: 2, defaults: { commandRules: [{ id: "rule", pattern: "tool", action: "deny" }] } },
  { version: 2, commandRules: [{ id: "rule", pattern: "tool", action: "deny", argvPrefix: [7] }] },
])("rejects invalid or unversioned command-rule policy %j", (policy) => {
  expect(parsePersistedExecApprovals(JSON.stringify(policy)).ok).toBe(false);
});
