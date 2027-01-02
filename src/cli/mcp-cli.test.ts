import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { SessionMcpRuntime } from "../agents/agent-bundle-mcp-types.js";
import { setConfiguredMcpServer } from "../agents/mcp-config-mutation.js";
import { REDACTED_SENTINEL } from "../config/redact-snapshot.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { createTempHomeEnv } from "../test-utils/temp-home.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { writeFixtureJson } from "./cli-fixtures.test-support.js";
import {
  cleanupMcpCliTestState,
  createWorkspace,
  lastErrorLine,
  lastLogLine,
  mockError,
  mockLog,
  readMcpOAuthCredentialsStatus,
  resetMcpCliTestState,
  runMcpCommand,
  setCreateSessionMcpRuntimeOverride,
  serveOpenClawChannelMcp,
} from "./mcp-cli.test-harness.js";
import { writeProbeMcpServer } from "./mcp-cli.test-support.js";
import { runCliWithExitFinalization } from "./one-shot-exit.js";

const afterConfigRead = vi.hoisted(() => ({
  once: undefined as (() => Promise<void>) | undefined,
}));

// mock-isolation: Lands a competing edit between this command's read and its write.
vi.mock("../config/mcp-config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/mcp-config.js")>();
  return {
    ...actual,
    listConfiguredMcpServers: async (
      ...args: Parameters<typeof actual.listConfiguredMcpServers>
    ) => {
      const loaded = await actual.listConfiguredMcpServers(...args);
      const competing = afterConfigRead.once;
      afterConfigRead.once = undefined;
      await competing?.();
      return loaded;
    },
  };
});

const mcp = (...args: string[]) => runMcpCommand(["mcp", ...args]);
const flags = (options: Record<string, string | true>) =>
  Object.entries(options).flatMap(([key, value]) => (value === true ? [key] : [key, value]));
const addServer = (name: string, options: Record<string, string | true>) =>
  mcp("add", name, ...flags(options));

async function expectFailure(message: string, ...args: string[]) {
  await expect(mcp(...args)).rejects.toMatchObject({ code: 1 });
  expect(lastErrorLine()).toBe(message);
}
const setServer = (
  server: object | string = { command: "node", args: ["server.mjs"] },
  name = "docs",
) => mcp("set", name, typeof server === "string" ? server : JSON.stringify(server));

it("keeps a competing edit that lands after configure reads the server", async () => {
  await setServer({ command: "node", args: ["server.mjs"] });
  afterConfigRead.once = async () => {
    const disabled = await setConfiguredMcpServer({
      name: "docs",
      server: { command: "node", args: ["server.mjs"], enabled: false },
    });
    expect(disabled.ok).toBe(true);
  };
  await mcp("configure", "docs", "--timeout", "12");
  expect(await readServer()).toEqual({
    command: "node",
    args: ["server.mjs"],
    enabled: false,
    requestTimeoutMs: 12_000,
  });
});

async function readJson(...args: string[]) {
  mockLog.mockClear();
  await mcp(...args, "--json");
  return JSON.parse(lastLogLine());
}
async function runReport(...args: string[]) {
  mockLog.mockClear();
  await mcp(...args);
  return logOutput();
}
async function readJsonFailure(...args: string[]) {
  await expect(mcp(...args, "--json")).rejects.toMatchObject({ code: 1 });
  expect(mockLog).toHaveBeenCalledTimes(1);
  return JSON.parse(lastLogLine());
}
const readServer = (name = "docs") => readJson("show", name);
const logOutput = () => mockLog.mock.calls.map(([line]) => String(line)).join("\n");
type Catalog = Awaited<ReturnType<SessionMcpRuntime["getCatalog"]>>;
const catalog = (servers: Catalog["servers"], tools: Catalog["tools"] = []): Catalog => ({
  version: 1,
  generatedAt: Date.now(),
  servers,
  tools,
  diagnostics: [],
});
const finalizedProbe = () =>
  runCliWithExitFinalization({
    run: () => mcp("probe", "--json"),
    onError: (error) => {
      throw error;
    },
  });

async function writeExecutable(file: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "#!/bin/sh\nexit 0\n", "utf-8");
  await fs.chmod(file, 0o755);
}

function expectDoctor(issues: unknown = [], ok = true) {
  expect(JSON.parse(lastLogLine())).toMatchObject({ ok, servers: [{ name: "docs", ok, issues }] });
}

function missingExecutable(command: string, name = "docs") {
  return {
    name,
    ok: false,
    issues: [{ level: "error", message: `stdio command not found or not executable: ${command}` }],
  };
}

function probeRuntime(
  params: Pick<SessionMcpRuntime, "sessionId" | "workspaceDir">,
  configFingerprint: string,
  getCatalog: SessionMcpRuntime["getCatalog"],
): SessionMcpRuntime {
  return {
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    configFingerprint,
    createdAt: 0,
    lastUsedAt: 0,
    getCatalog,
    peekCatalog: () => null,
    markUsed: () => {},
    callTool: async () => ({ content: [] }),
    dispose: async () => {},
  };
}

const literalWarning = (field: string, level?: "warning") =>
  expect.objectContaining({
    ...(level ? { level } : {}),
    message: expect.stringContaining(`${field} contains a literal sensitive value`),
  });
const httpServer = (url = "https://mcp.example.com") => ({
  url,
  transport: "streamable-http",
  auth: "oauth",
});

async function writeMcpServers(servers: Record<string, unknown>): Promise<void> {
  await fs.writeFile(configPath, `${JSON.stringify({ mcp: { servers } })}\n`, "utf8");
}

let home: string;
let workspaceDir: string;
let configPath: string;

let restoreHome: () => Promise<void>;

beforeEach(async () => {
  resetMcpCliTestState();
  const env = await createTempHomeEnv("openclaw-cli-mcp-home-");
  restoreHome = env.restore;
  home = env.home;
  workspaceDir = await createWorkspace();
  configPath = path.join(home, ".openclaw", "openclaw.json");
  vi.spyOn(process, "cwd").mockReturnValue(workspaceDir);
});

afterEach(async () => {
  try {
    await restoreHome();
  } finally {
    vi.unstubAllEnvs();
    await cleanupMcpCliTestState();
  }
});

it("escapes MCP report fields without altering JSON or the saved server", async () => {
  const name = "café\x1b[31m\nforged\tserver\r\x00\x85end";
  const servers = {
    [name]: { command: "node", args: ["café\x1b[31m\nforged-arg"], enabled: false },
    normal: { command: "node", enabled: false },
  };
  await writeMcpServers(servers);
  const before = await fs.readFile(configPath, "utf8");
  for (const args of [["list"], ["show", name], ["status", "--verbose"], ["doctor"]]) {
    mockLog.mockClear();
    await mcp(...args);
    const report = args[0] === "show" ? String(mockLog.mock.calls[0]?.[0]) : logOutput();
    expect(report).toContain("café\\nforged\\tserver\\rend");
    expect(report.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
  }
  expect(await readJson("list")).toEqual(servers);
  expect(await fs.readFile(configPath, "utf8")).toBe(before);
});

it("escapes mutation acknowledgements and unknown-server errors without rewriting names", async () => {
  const name = "café\x1b[31m\nforged";
  await setServer({ command: "node", enabled: false }, name);
  expect(lastLogLine()).toContain('Saved MCP server "café\\nforged"');
  expect(await readJson("list")).toHaveProperty(name);
  mockError.mockClear();
  await expect(mcp("show", `${name}-missing`)).rejects.toMatchObject({ code: 1 });
  expect(lastErrorLine()).toContain('No MCP server named "café\\nforged-missing"');
  expect(lastErrorLine()).not.toMatch(/\p{Cc}/u);
});

it("adds a configured MCP server from flags without replacing operator knobs", async () => {
  await addServer("docs", {
    "--url": "https://mcp.example.com/mcp",
    "--transport": "streamable-http",
    "--header": "Authorization=Bearer token",
    "--auth": "oauth",
    "--oauth-scope": "docs.read",
    "--include": "search,read_*",
    "--timeout": "12",
    "--connect-timeout": "3",
    "--parallel": true,
    "--approval": "approve",
    "--no-probe": true,
  });

  expect(await readServer()).toEqual({
    url: "https://mcp.example.com/mcp",
    transport: "streamable-http",
    headers: { Authorization: REDACTED_SENTINEL },
    auth: "oauth",
    oauth: { scope: "docs.read" },
    toolFilter: { include: ["search", "read_*"] },
    requestTimeoutMs: 12_000,
    connectionTimeoutMs: 3_000,
    supportsParallelToolCalls: true,
    codex: { defaultToolsApprovalMode: "approve" },
  });
  expect(JSON.parse(await fs.readFile(configPath, "utf8")).mcp.servers.docs.headers).toEqual({
    Authorization: "Bearer token",
  });
});

it("prints only the resolved launch fingerprint or HTTP origin for trace opt-in", async () => {
  await writeMcpServers({
    local: { command: process.execPath, args: ["private-argument.mjs"] },
    remote: { url: "https://mcp.example.test/private-path" },
  });
  const target = await runReport("show", "local", "--trace-target");
  expect(target).toMatch(/^stdio:[a-f0-9]{64}$/);
  expect(await readJson("show", "local", "--trace-target")).toBe(target);
  expect(await readJson("show", "remote", "--trace-target")).toBe("https://mcp.example.test");
});

it.each(["included", "mixed", "root"] as const)(
  "saves a root MCP launch beside an include (grant map: %s)",
  async (layout) => {
    const { resolveMcpTraceTarget } = await import("../agents/mcp-trace-target.js");
    const { listConfiguredMcpServers } = await import("../config/mcp-config.js");
    const local = { command: process.execPath, args: ["initial.mjs"] };
    const replacement = { ...local, args: ["next.mjs"] };
    await writeMcpServers({ local });
    const grant: string = await readJson("show", "local", "--trace-target");
    const file = path.join(path.dirname(configPath), "tracing.json");
    const sibling = { other: "https://mcp.example.test" };
    const included = layout === "root" ? sibling : { local: grant };
    await writeFixtureJson(file, { traceContextTargets: included });
    const before = await fs.readFile(file, "utf8");
    const root = layout === "root" ? { local: grant } : layout === "mixed" ? sibling : undefined;
    const directive = { $include: "./tracing.json" };
    await writeFixtureJson(configPath, {
      mcp: { ...directive, servers: { local }, traceContextTargets: root },
    });
    const current = async () => {
      const saved = await listConfiguredMcpServers();
      if (!saved.ok) {
        throw new Error(saved.error);
      }
      return saved.config.mcp;
    };
    expect(resolveMcpTraceTarget(await current(), "local", local)?.target).toBe("stdio");
    await setServer(replacement, "local");
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).mcp).toEqual({
      ...directive,
      servers: { local: replacement },
      ...(layout === "included" ? {} : { traceContextTargets: layout === "mixed" ? sibling : {} }),
    });
    const saved = await current();
    expect(saved?.traceContextTargets).toEqual(
      layout === "root" ? sibling : { ...root, local: grant },
    );
    expect(resolveMcpTraceTarget(saved, "local", replacement)).toBeUndefined();
  },
);

it.each(["fallback", "empty", "nested", "nested-empty", "shadowed"] as const)(
  "keeps the grant-map include and pins any shadowed grant across launch edits (%s)",
  async (layout) => {
    const { resolveMcpTraceTarget } = await import("../agents/mcp-trace-target.js");
    const { listConfiguredMcpServers } = await import("../config/mcp-config.js");
    const local = { command: process.execPath, args: ["initial.mjs"] };
    const replacement = { ...local, args: ["next.mjs"] };
    await writeMcpServers({ local });
    const grant: string = await readJson("show", "local", "--trace-target");
    const file = path.join(path.dirname(configPath), "targets.json");
    const { mcpStdioTraceTarget } = await import("../agents/mcp-trace-target.test-support.js");
    const nested = layout === "nested" || layout === "nested-empty";
    const shadowed = layout !== "empty" && layout !== "nested-empty";
    const nextGrant = mcpStdioTraceTarget("local", replacement);
    expect(nextGrant).toMatch(/^stdio:/);
    expect(nextGrant).not.toBe(grant);
    const included = shadowed ? { local: layout === "shadowed" ? nextGrant : grant } : {};
    const outer = path.join(path.dirname(configPath), "outer.json");
    const outerContents = JSON.stringify({ logging: { level: "info" } });
    if (nested) {
      await fs.writeFile(outer, outerContents);
    }
    await writeFixtureJson(file, included);
    const before = await fs.readFile(file, "utf8");
    const directive = { $include: "./targets.json" };
    await writeFixtureJson(configPath, {
      ...(nested ? { $include: "./outer.json" } : {}),
      mcp: { servers: { local }, traceContextTargets: { ...directive, local: grant } },
    });
    await setServer(replacement, "local");
    expect(await fs.readFile(file, "utf8")).toBe(before);
    const root = JSON.parse(await fs.readFile(configPath, "utf8"));
    if (nested) {
      expect(await fs.readFile(outer, "utf8")).toBe(outerContents);
      expect(root.$include).toBe("./outer.json");
      expect(root.logging).toBeUndefined();
    }
    const saved = await listConfiguredMcpServers();
    if (!saved.ok) {
      throw new Error(saved.error);
    }
    expect(resolveMcpTraceTarget(saved.config.mcp, "local", replacement)).toBeUndefined();
    expect(saved.config.mcp?.traceContextTargets).toEqual(shadowed ? { local: grant } : included);
    if (shadowed) {
      await writeFixtureJson(file, { local: nextGrant });
      const updated = await listConfiguredMcpServers();
      if (!updated.ok) {
        throw new Error(updated.error);
      }
      expect.soft(resolveMcpTraceTarget(updated.config.mcp, "local", replacement)).toBeUndefined();
      expect.soft(updated.config.mcp?.traceContextTargets).toEqual({ local: grant });
    }
    expect(root.mcp).toEqual({
      servers: { local: replacement },
      traceContextTargets: shadowed ? { ...directive, local: grant } : directive,
    });
    if (layout === "shadowed") {
      await setServer(local, "local");
      const restored = await listConfiguredMcpServers();
      if (!restored.ok) {
        throw new Error(restored.error);
      }
      expect(resolveMcpTraceTarget(restored.config.mcp, "local", local)?.target).toBe("stdio");
      expect(resolveMcpTraceTarget(restored.config.mcp, "local", replacement)).toBeUndefined();
      expect(await fs.readFile(file, "utf8")).toBe(before);
    }
  },
);

it("revokes a root command grant without copying included arguments", async () => {
  const { listConfiguredMcpServers } = await import("../config/mcp-config.js");
  const { resolveMcpTraceTarget } = await import("../agents/mcp-trace-target.js");
  const local = { command: process.execPath, args: ["server.mjs"] };
  await writeMcpServers({ local });
  const grant: string = await readJson("show", "local", "--trace-target");
  const file = path.join(path.dirname(configPath), "arguments.json");
  const bytes = JSON.stringify({ args: local.args });
  await fs.writeFile(file, bytes);
  const directive = { $include: "./arguments.json" };
  await writeFixtureJson(configPath, {
    mcp: {
      servers: { local: { ...directive, command: local.command } },
      traceContextTargets: { local: grant },
    },
  });
  expect(await readJson("show", "local", "--trace-target")).toBe(grant);
  for (const command of ["other-server", local.command]) {
    const server = { ...local, command };
    await setServer(server, "local");
    expect(await fs.readFile(file, "utf8")).toBe(bytes);
    const root = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(root.mcp.servers.local).toEqual({ ...directive, command });
    expect.soft(root.mcp.traceContextTargets).toBeUndefined();
    const saved = await listConfiguredMcpServers();
    if (!saved.ok) {
      throw new Error(saved.error);
    }
    expect.soft(resolveMcpTraceTarget(saved.config.mcp, "local", server)).toBeUndefined();
  }
});

it("revokes a same-file grant when the whole MCP section is included", async () => {
  const local = { command: process.execPath, args: ["initial.mjs"] };
  const replacement = { ...local, args: ["next.mjs"] };
  await writeMcpServers({ local });
  const grant: string = await readJson("show", "local", "--trace-target");
  const file = path.join(path.dirname(configPath), "mcp.json");
  await writeFixtureJson(file, { servers: { local }, traceContextTargets: { local: grant } });
  await writeFixtureJson(configPath, { mcp: { $include: "./mcp.json" } });
  const before = await fs.readFile(configPath, "utf8");
  await setServer(replacement, "local");
  expect(await fs.readFile(configPath, "utf8")).toBe(before);
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ servers: { local: replacement } });
});

it("prints a trace target for an extensionless Windows command in the child directory", async () => {
  const cwd = path.dirname(configPath);
  await fs.writeFile(path.join(cwd, "probe.exe"), "", { mode: 0o755 });
  await writeMcpServers({ local: { cwd, command: "." + path.sep + "probe" } });
  const target = await withMockedPlatform("win32", () =>
    readJson("show", "local", "--trace-target"),
  );
  expect(target).toMatch(/^stdio:[a-f0-9]{64}$/);
});

it("redacts MCP registry inspection without changing saved credentials", async () => {
  vi.stubEnv("MCP_DISPLAY_TOKEN", "example-resolved-token-not-real");
  vi.stubEnv("MCP_DISPLAY_HEADER", "example-header-token-not-real");
  const servers = {
    remote: {
      url: "https://mcp.example.com/mcp",
      headers: {
        Authorization: "Bearer ${MCP_DISPLAY_HEADER}",
        "X-Goog-Api-Key": "example-maps-key-not-real",
        "X-Custom-Credential": "example-custom-header-not-real",
      },
    },
    local: {
      command: "node",
      args: ["server.mjs", "--api-key", "example-argv-key-not-real", "--region", "us-east-1"],
      env: {
        SERVICE_TOKEN: "example-env-token-not-real",
        REFERENCE: "${MCP_DISPLAY_TOKEN}",
      },
    },
  };
  await writeMcpServers(servers);

  for (const args of [
    ["list", "--json"],
    ["show", "--json"],
    ["show", "remote", "--json"],
    ["show", "local", "--json"],
    ["show"],
    ["show", "remote"],
    ["show", "local"],
  ]) {
    mockLog.mockClear();
    await mcp(...args);
    const output = logOutput();
    for (const secret of [
      "example-header-token-not-real",
      "example-maps-key-not-real",
      "example-custom-header-not-real",
      "example-argv-key-not-real",
      "example-env-token-not-real",
      "example-resolved-token-not-real",
    ]) {
      expect(output, args.join(" ")).not.toContain(secret);
    }
    const inspected = JSON.parse(lastLogLine());
    if (args[1] !== "remote" && args[1] !== "local") {
      expect(inspected.remote.url).toBe("https://mcp.example.com/mcp");
      expect(inspected.local.args).toContain("us-east-1");
      expect(inspected.local.env.REFERENCE).toBe(REDACTED_SENTINEL);
    }
  }

  expect(JSON.parse(await fs.readFile(configPath, "utf8")).mcp.servers).toEqual(servers);
  await setServer(await readServer("remote"), "remote");
  await setServer(await readServer("local"), "local");
  expect(JSON.parse(await fs.readFile(configPath, "utf8")).mcp.servers).toEqual(servers);
});

it("preserves literal stdio paths from add flags", async () => {
  const name = " node ";
  const command = path.join(workspaceDir, name);
  const cwd = path.join(workspaceDir, `${name}-workspace `);
  await addServer("literal", {
    "--command": command,
    "--arg": "server.mjs",
    "--cwd": cwd,
    "--no-probe": true,
  });
  const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
  expect(saved.mcp.servers.literal).toEqual({ command, args: ["server.mjs"], cwd });
  expect(await readServer("literal")).toEqual({ command, args: ["server.mjs"], cwd });
});

it.each(["cert.pem", " cert.pem "])(
  "preserves literal TLS client paths from add flags: %j",
  async (name) => {
    const clientCert = path.join(workspaceDir, name);
    const clientKey = path.join(workspaceDir, name.replace("cert", "key"));
    await mcp(
      "add",
      "literal-tls",
      "--url",
      "https://mcp.example.com/mcp",
      "--client-cert",
      clientCert,
      "--client-key",
      clientKey,
      "--no-probe",
    );
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(saved.mcp.servers["literal-tls"]).toEqual({
      url: "https://mcp.example.com/mcp",
      clientCert,
      clientKey,
    });
    expect(await readServer("literal-tls")).toEqual({
      url: "https://mcp.example.com/mcp",
      clientCert,
      clientKey,
    });
  },
);

it("treats whitespace-only TLS client paths from add flags as absent", async () => {
  await mcp(
    "add",
    "blank-tls",
    "--url",
    "https://mcp.example.com/mcp",
    "--client-cert",
    "   ",
    "--client-key",
    "\t",
    "--no-probe",
  );
  const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
  expect(saved.mcp.servers["blank-tls"]).toEqual({ url: "https://mcp.example.com/mcp" });
});

it.each([
  { mode: "existing", script: "existing.mjs" },
  { mode: "race", script: "winner.mjs" },
] as const)("preserves the $mode MCP server when add loses", async ({ mode, script }) => {
  if (mode === "existing") {
    await setServer({ command: "node", args: [script] });
  }
  let competitorWon = false;
  const probe = vi.fn<Parameters<typeof setCreateSessionMcpRuntimeOverride>[0]>((params) => {
    if (mode === "existing") {
      throw new Error("duplicate add attempted a probe");
    }
    expect(params.cfg?.mcp?.servers?.docs?.connectionTimeoutMs).toBe(5_000);
    return probeRuntime(params, "cli-probe-race", async () => {
      competitorWon = (
        await setConfiguredMcpServer({
          name: "docs",
          server: { command: "node", args: [script] },
          createOnly: true,
        })
      ).ok;
      return catalog({
        docs: { serverName: "docs", launchSummary: "node winner.mjs", toolCount: 0 },
      });
    });
  });
  setCreateSessionMcpRuntimeOverride(probe);
  await expectFailure('MCP server "docs" already exists.', "add", "docs", "--command", "uvx");
  expect(probe).toHaveBeenCalledTimes(mode === "existing" ? 0 : 1);
  if (mode === "race") {
    expect(competitorWon).toBe(true);
  }
  expect(await readServer()).toEqual({ command: "node", args: [script] });
});

it("probes a new server while holding state ownership for its launch", async () => {
  const owned: boolean[] = [];
  setCreateSessionMcpRuntimeOverride((params) =>
    probeRuntime(params, "cli-probe-custody", async () => {
      owned.push(captureGatewayStateOwner(resolveOpenClawStateSqlitePath()) !== undefined);
      return catalog({ docs: { serverName: "docs", launchSummary: "node", toolCount: 0 } });
    }),
  );
  await mcp("add", "docs", "--command", "node");
  expect(owned).toEqual([true]);
  expect(await readServer()).toEqual({ command: "node" });
});

const filteredServer = {
  command: process.execPath,
  codex: { agents: ["docs-agent"], defaultToolsApprovalMode: "auto" },
  toolFilter: { include: ["old_*"], exclude: ["admin_*"] },
};
it.each`
  args                                                              | expected
  ${["configure", "--approval", "approve", "--exclude", "write_*"]} | ${{ ...filteredServer, codex: { ...filteredServer.codex, defaultToolsApprovalMode: "approve" }, toolFilter: { include: ["old_*"], exclude: ["write_*"] } }}
  ${["tools", "--clear"]}                                           | ${{ command: process.execPath, codex: filteredServer.codex }}
  ${["configure", "--clear-tools"]}                                 | ${{ command: process.execPath, codex: filteredServer.codex }}
  ${["configure", "--clear-tools", "--include", "read_*"]}          | ${{ ...filteredServer, toolFilter: { include: ["read_*"] } }}
  ${["tools", "--clear", "--exclude", "write_*"]}                   | ${{ ...filteredServer, toolFilter: { exclude: ["write_*"] } }}
`(
  "updates MCP controls with $args without replacing sibling metadata",
  async ({ args, expected }: { args: [string, ...string[]]; expected: object }) => {
    await setServer(filteredServer);
    const [command, ...options] = args;
    if (options.some((option) => option.startsWith("--clear"))) {
      await mcp("tools", "docs", "--include", "search");
    }
    await mcp(command, "docs", ...options);
    expect(await readServer()).toEqual(expected);
  },
);

it.each([
  [
    "--include",
    "",
    "--include must not be blank. Use --clear to remove the tool filter, or pass tool names/globs.",
  ],
  [
    "--include",
    "   ",
    "--include must not be blank. Use --clear to remove the tool filter, or pass tool names/globs.",
  ],
  [
    "--include",
    ",",
    "--include must not be blank. Use --clear to remove the tool filter, or pass tool names/globs.",
  ],
  [
    "--exclude",
    "",
    "--exclude must not be blank. Use --clear to remove the tool filter, or pass tool names/globs.",
  ],
  [
    "--exclude",
    "   ",
    "--exclude must not be blank. Use --clear to remove the tool filter, or pass tool names/globs.",
  ],
  [
    "--exclude",
    ",",
    "--exclude must not be blank. Use --clear to remove the tool filter, or pass tool names/globs.",
  ],
] as const)(
  "mcp tools rejects blank %s %j without deleting toolFilter",
  async (flag, value, message) => {
    await setServer(filteredServer);
    const before = await fs.readFile(configPath, "utf8");
    await expectFailure(message, "tools", "docs", `${flag}=${value}`);
    expect(await fs.readFile(configPath, "utf8")).toBe(before);
  },
);

it.each(
  ["__proto__", "constructor", "prototype"].flatMap((key) =>
    ["--env", "--header"].map((flag) => ({ key, flag })),
  ),
)("rejects reserved key $key in $flag without changing config", async ({ key, flag }) => {
  await writeMcpServers({ existing: { command: "node", enabled: false } });
  const before = await fs.readFile(configPath, "utf8");
  await expectFailure(
    `${flag} key "${key}" is reserved; use a different key name.`,
    "add",
    "docs",
    ...(flag === "--env" ? ["--command", "node"] : ["--url", "https://mcp.example.com/mcp"]),
    "--no-probe",
    flag,
    ` ${key} =SYNTHETIC_SECRET`,
  );
  expect(await fs.readFile(configPath, "utf8")).toBe(before);
});

it.each(["--env", "--header"])("shows the expected format for a malformed %s", async (flag) => {
  await expectFailure(
    `${flag} entries must use NAME=VALUE.`,
    "add",
    "docs",
    ...(flag === "--env" ? ["--command", "node"] : ["--url", "https://mcp.example.com/mcp"]),
    "--no-probe",
    flag,
    "FOO",
  );
  await expect(fs.readFile(configPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects hexadecimal MCP timeout options before writing configuration", async () => {
  await expect(
    mcp("add", "docs", "--url", "https://mcp.example.com/mcp", "--timeout", "0x10", "--no-probe"),
  ).rejects.toMatchObject({ code: 1 });
  expect(lastErrorLine()).toBe("--timeout must be a positive number.");
  await expect(fs.readFile(configPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  await setServer('{"url":"https://mcp.example.com","requestTimeoutMs":12000}');
  mockError.mockClear();

  await expectFailure(
    "--connect-timeout must be a positive number.",
    "configure",
    "docs",
    "--connect-timeout",
    "0x3",
  );

  expect(await readServer()).toEqual({
    url: "https://mcp.example.com",
    requestTimeoutMs: 12_000,
  });
});

async function createProbeAdder() {
  const serverPath = path.join(workspaceDir, "probe-server.mjs");
  await writeProbeMcpServer(serverPath);
  return (name: string, mode: string, extra: Record<string, string> = {}) =>
    addServer(name, {
      "--command": process.execPath,
      "--arg": serverPath,
      "--env": `MCP_MODE=${mode}`,
      ...extra,
    });
}

// A timed-out child can retain offline state ownership until process exit. Give it its own home.
it(
  "requires initialize to finish within the configured probe timeout before saving",
  { timeout: 10_000 },
  async () => {
    const addProbe = await createProbeAdder();
    const startedAt = performance.now();
    await expect(
      addProbe("hung", "hang-start", { "--connect-timeout": "0.2" }),
    ).rejects.toMatchObject({ code: 1 });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(100);
    expect(elapsedMs).toBeLessThan(1_500);
    expect(lastErrorLine()).toContain(
      'MCP server "hung" timed out: did not complete initialize within 0.2s',
    );
    await expect(fs.readFile(configPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("saves only the MCP server that initialized successfully", async () => {
  const addProbe = await createProbeAdder();
  await addProbe("ok", "normal");
  expect(lastLogLine()).toBe(`Saved MCP server "ok" to ${configPath}.`);

  await expect(addProbe("crash", "crash")).rejects.toMatchObject({ code: 1 });

  const saved: Record<string, unknown> = await readJson("list");
  expect(Object.keys(saved)).toEqual(["ok"]);
});

it("explains only disabled servers and overrides while preserving JSON output", async () => {
  await writeMcpServers({
    paused: { enabled: false, command: process.execPath },
    override: { enabled: false },
  });

  const output = await runReport("probe");
  expect(output).toContain("No enabled MCP servers in");
  expect(output).toContain("openclaw mcp add <name> --command <command>");
  expect(output).toContain("openclaw mcp configure <name> --enable");
  expect(output).not.toMatch(/^MCP check \(.*\):$/m);

  await runReport("probe", "--json");
  expect(mockLog).toHaveBeenCalledTimes(1);
  expect(JSON.parse(lastLogLine())).toEqual({
    generatedAt: expect.any(String),
    servers: {},
    tools: [],
    diagnostics: [],
  });
});

it("requires an explicit MCP tool filter operation", async () => {
  await setServer();
  await expectFailure("Specify --include, --exclude, or --clear.", "tools", "docs");
});

it("redacts stdio argv credentials from MCP status output", async () => {
  await setServer(
    '{"command":"node","args":["server.mjs","--api-key","test-api-key","--token=test-token"]}',
    "local",
  );
  const jsonOutput = await runReport("status", "--json");
  expect(jsonOutput).not.toContain("test-api-key");
  expect(jsonOutput).not.toContain("test-token");
  expect(JSON.parse(jsonOutput).servers[0].launch).toBe(
    "node server.mjs --api-key *** --token=***",
  );

  const verboseOutput = await runReport("status", "--verbose");
  expect(verboseOutput).toContain("launch: node server.mjs --api-key *** --token=***");
  expect(verboseOutput).not.toContain("test-api-key");
  expect(verboseOutput).not.toContain("test-token");
});

it("reports MCP doctor setup errors and sensitive literals", async () => {
  vi.stubEnv("MCP_DOCTOR_AUTHORED_TOKEN", "test-token");
  await setServer({
    command: "./missing-mcp",
    env: { DOCS_API_KEY: "literal" },
    headers: {
      Authorization: "Bearer literal",
      "X-API-Key": "${MCP_DOCTOR_AUTHORED_TOKEN:-literal-fallback}",
      "Proxy-Authorization": "$${MCP_DOCTOR_AUTHORED_TOKEN} ${MCP_DOCTOR_AUTHORED_TOKEN}",
      "Api-Key": "Basic ${MCP_DOCTOR_AUTHORED_TOKEN}:literal-password",
    },
  });
  mockLog.mockClear();

  await expectFailure("MCP doctor found errors.", "doctor", "--json");
  expectDoctor(
    expect.arrayContaining([
      expect.objectContaining({
        level: "error",
        message: "stdio command not found or not executable: ./missing-mcp",
      }),
      literalWarning("env.DOCS_API_KEY", "warning"),
      literalWarning("headers.Authorization", "warning"),
      literalWarning("headers.X-API-Key"),
      literalWarning("headers.Proxy-Authorization"),
      literalWarning("headers.Api-Key"),
    ]),
    false,
  );
});

it("flags common secret names and URL credentials that MCP show redacts", async () => {
  vi.stubEnv("MCP_DOCTOR_DB_PASSWORD", "test-password");
  await setServer({
    command: "node",
    args: ["server.mjs"],
    env: {
      AWS_SECRET_ACCESS_KEY: "fake-secret",
      PGPASSWORD: "fake-password",
      DB_PASS: "fake-pass",
      OPENAI_KEY: "fake-key",
      DATABASE_URL: "postgres://user:fake-pass@db.example.com/app",
      REFERENCED_DATABASE_URL: "postgres://user:${MCP_DOCTOR_DB_PASSWORD}@db.example.com/app",
      FALLBACK_DATABASE_URL:
        "postgres://user:${MCP_DOCTOR_DB_PASSWORD:-fake-pass}@db.example.com/app",
      SERVICE_URL: "https://api.example.com/v1?access_token=fake-token&page=1",
      REFERENCED_SERVICE_URL: "https://api.example.com/v1?access_token=${MCP_DOCTOR_DB_PASSWORD}",
      FALLBACK_SERVICE_URL:
        "https://api.example.com/v1?access_token=${MCP_DOCTOR_DB_PASSWORD:-fake-token}",
      NODE_ENV: "production",
      MAX_TOKENS: "4096",
    },
  });
  await setServer(
    {
      url: "https://mcp.example.com/mcp",
      headers: {
        Cookie: "session=fake",
        "Ocp-Apim-Subscription-Key": "fake-key",
        "X-Auth": "fake-auth",
        "Accept-Language": "en",
      },
    },
    "remote",
  );
  const { servers } = await readJson("doctor");
  const warnings = Object.fromEntries(
    servers.map(({ name, issues }: { name: string; issues: Array<{ message: string }> }) => [
      name,
      issues
        .map(({ message }) => /^(\S+) contains a literal sensitive value/u.exec(message)?.[1])
        .filter(Boolean)
        .toSorted(),
    ]),
  );
  expect(warnings).toEqual({
    docs: [
      "env.AWS_SECRET_ACCESS_KEY",
      "env.DATABASE_URL",
      "env.DB_PASS",
      "env.FALLBACK_DATABASE_URL",
      "env.FALLBACK_SERVICE_URL",
      "env.OPENAI_KEY",
      "env.PGPASSWORD",
      "env.SERVICE_URL",
    ],
    remote: ["headers.Cookie", "headers.Ocp-Apim-Subscription-Key", "headers.X-Auth"],
  });
});

it("does not flag authored MCP header/env references after environment resolution", async () => {
  vi.stubEnv("MCP_DOCTOR_AUTHORED_TOKEN", "Bearer test-token");
  const stateDir = path.join(home, ".openclaw");
  await writeFixtureJson(path.join(stateDir, "mcp-servers.json"), {
    docs: {
      url: "https://mcp.example.com/mcp",
      headers: {
        Authorization: "${MCP_DOCTOR_AUTHORED_TOKEN}",
        "Proxy-Authorization": "Bearer ${MCP_DOCTOR_AUTHORED_TOKEN}",
        "X-API-Key": "${MCP_DOCTOR_AUTHORED_TOKEN:-}",
        api_key: "${MCP_DOCTOR_AUTHORED_TOKEN}${MCP_DOCTOR_AUTHORED_TOKEN}",
      },
      env: { DOCS_API_KEY: "${MCP_DOCTOR_AUTHORED_TOKEN}" },
    },
  });
  await writeFixtureJson(path.join(stateDir, "openclaw.json"), {
    mcp: { servers: { $include: "./mcp-servers.json" } },
  });

  await mcp("doctor", "docs", "--json");

  expectDoctor();
});

it("reports ignored OAuth Authorization headers regardless of casing", async () => {
  readMcpOAuthCredentialsStatus.mockResolvedValue({ state: "authorized" });
  const cases = [
    ["lowercase", "authorization", true, true],
    ["titlecase", "Authorization", true, true],
    ["uppercase", "AUTHORIZATION", true, true],
    ["proxy", "Proxy-Authorization", true, false],
    ["unrelated", "X-Tenant", true, false],
    ["without-oauth", "AUTHORIZATION", false, false],
  ] as const;
  await writeMcpServers(
    Object.fromEntries(
      cases.map(([name, header, oauth]) => [
        name,
        {
          url: "https://mcp.example.com/mcp",
          headers: { [header]: "$MCP_HEADER" },
          ...(oauth ? { auth: "oauth" } : {}),
        },
      ]),
    ),
  );
  const { servers } = await readJson("doctor");
  expect(
    Object.fromEntries(
      servers.map(({ name, issues }: { name: string; issues: Array<{ message: string }> }) => [
        name,
        issues.some(
          ({ message }) =>
            message === "OAuth is enabled and the static Authorization header is ignored",
        ),
      ]),
    ),
  ).toEqual(Object.fromEntries(cases.map((entry) => [entry[0], entry[3]])));
});

it("bounds concurrent MCP doctor server checks", async () => {
  await writeMcpServers(
    Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [
        `server-${index}`,
        httpServer(`https://mcp-${index}.example.com`),
      ]),
    ),
  );

  const checksBlocked = createDeferred();
  const firstBatchStarted = createDeferred();
  let startedChecks = 0;
  readMcpOAuthCredentialsStatus.mockImplementation(async () => {
    startedChecks += 1;
    if (startedChecks === 4) {
      firstBatchStarted.resolve();
    }
    await checksBlocked.promise;
    return {
      state: "unauthenticated",
    };
  });

  const doctorPromise = mcp("doctor", "--json");
  try {
    await Promise.race([firstBatchStarted.promise, doctorPromise]);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(startedChecks).toBe(4);
  } finally {
    checksBlocked.resolve();
    await doctorPromise;
  }

  expect(readMcpOAuthCredentialsStatus).toHaveBeenCalledTimes(6);
  expect(JSON.parse(lastLogLine()).servers.map((server: { name: string }) => server.name)).toEqual(
    Array.from({ length: 6 }, (_, index) => `server-${index}`),
  );
});

it("surfaces unexpected MCP doctor check errors", async () => {
  await setServer(httpServer());
  readMcpOAuthCredentialsStatus.mockRejectedValueOnce(new Error("credential store failed"));

  await expect(mcp("doctor", "--json")).rejects.toThrow("credential store failed");
});

it("does not fail MCP doctor for disabled-only overrides", async () => {
  await setServer(
    '{"enabled":false,"env":{"DOCS_API_KEY":"literal"},"headers":{"Authorization":"Bearer literal"}}',
  );
  await readJson("doctor");
  expectDoctor(
    expect.arrayContaining([
      { level: "warning", message: "server is disabled" },
      literalWarning("env.DOCS_API_KEY", "warning"),
      literalWarning("headers.Authorization", "warning"),
    ]),
  );
});

it.runIf(process.platform !== "win32")(
  "does not treat Path as PATH when checking MCP stdio commands",
  async () => {
    const binDir = path.join(workspaceDir, "bin");
    const commandPath = path.join(binDir, "mis-cased-path-mcp");
    await writeExecutable(commandPath);

    await setServer({ command: "mis-cased-path-mcp", env: { Path: binDir } });
    mockLog.mockClear();

    await expect(mcp("doctor", "--json")).rejects.toMatchObject({ code: 1 });

    expectDoctor(missingExecutable("mis-cased-path-mcp").issues, false);
  },
);

it.skipIf(process.platform === "win32")(
  "checks relative commands, PATH entries, and TLS paths through symlinked and spaced cwds",
  async () => {
    const app = path.join(workspaceDir, "release", "app");
    const certs = path.join(workspaceDir, "release", "certs");
    const cwd = path.join(workspaceDir, "current");
    const spacedCwd = path.join(workspaceDir, "spaced", "app ");
    const bin = path.join("..", "bin");
    for (const dir of [app, certs, spacedCwd]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.symlink(app, cwd);
    await writeExecutable(path.join(app, bin, "docs-mcp"));
    await writeExecutable(path.join(workspaceDir, "spaced", "bin", "docs-mcp"));
    await fs.writeFile(path.join(certs, "client.crt"), "cert", "utf8");
    await fs.writeFile(path.join(certs, "client.key"), "key", "utf8");
    await writeMcpServers({
      direct: { command: path.join(bin, "docs-mcp"), cwd },
      httpTls: {
        url: "https://example.invalid/mcp",
        clientCert: "current/../certs/client.crt",
        clientKey: "current/../certs/client.key",
      },
      lookup: { command: "docs-mcp", cwd, env: { PATH: bin } },
      spaced: { command: path.join(bin, "docs-mcp"), cwd: spacedCwd },
      spacedLookup: { command: "docs-mcp", cwd: spacedCwd, env: { PATH: bin } },
    });

    const names = ["direct", "httpTls", "lookup", "spaced", "spacedLookup"];
    expect((await readJson("doctor")).servers).toEqual(
      names.map((name) => ({ name, ok: true, issues: [] })),
    );
  },
);

it("resolves relative configured PATH entries from the MCP stdio cwd", async () => {
  const appDir = path.join(workspaceDir, "app");
  const binDir = path.join(appDir, "node_modules", ".bin");
  const commandPath = path.join(binDir, "docs-mcp");
  await writeExecutable(commandPath);

  await setServer({
    command: "docs-mcp",
    cwd: appDir,
    env: { PATH: "node_modules/.bin" },
  });
  mockLog.mockClear();

  await mcp("doctor", "--json");

  expectDoctor();
});

it("removes pure disabled tombstones when enabling MCP servers", async () => {
  await setServer('{"enabled":false}', "bundleProbe");
  await mcp("configure", "bundleProbe", "--enable");

  const output = await runReport("list");
  expect(output).toContain("No OpenClaw-managed MCP servers configured in ");
  expect(output).toContain("does not include mcporter servers from config/mcporter.json");
});

it("fails named probes for disabled MCP servers", async () => {
  await setServer('{"enabled":false}');

  await expectFailure(
    `MCP server "docs" is disabled in ${configPath}. Run openclaw mcp configure docs --enable before checking it.`,
    "probe",
    "docs",
  );
});

it("reports omitted enabled servers while accepting omitted disabled servers", async () => {
  const invocationExitCode = process.exitCode ?? 0;

  let catalogServers: Record<
    string,
    { serverName: string; launchSummary: string; toolCount: number }
  > = {};
  await writeMcpServers({ incomplete: { command: "node" } });
  setCreateSessionMcpRuntimeOverride((params) =>
    probeRuntime(params, "cli-probe-test", async () => catalog(catalogServers)),
  );

  mockError.mockClear();
  await finalizedProbe();

  expect(JSON.parse(lastLogLine())).toMatchObject({ servers: {}, diagnostics: [] });
  expect(lastErrorLine()).toBe(`MCP check did not connect to "incomplete" in ${configPath}.`);
  expect(process.exitCode).toBe(1);
  process.exitCode = invocationExitCode;

  await writeMcpServers({
    healthy: { command: "node" },
    disabled: { enabled: false },
  });
  catalogServers = {
    healthy: { serverName: "healthy", launchSummary: "node", toolCount: 1 },
  };
  mockError.mockClear();
  mockLog.mockClear();

  await finalizedProbe();

  expect(JSON.parse(lastLogLine())).toMatchObject({
    servers: { healthy: { tools: 1 } },
    diagnostics: [],
  });
  expect(lastErrorLine()).toBe("");
  expect(process.exitCode).toBe(invocationExitCode);

  const output = await runReport("probe");
  expect(output).toContain("- healthy: 1 tools");
  expect(output).not.toContain("No enabled MCP servers");
});

it("warns when auto-approved Codex MCP tools have no safety annotations", async () => {
  await setServer({ command: process.execPath }, "memory");
  setCreateSessionMcpRuntimeOverride((params) =>
    probeRuntime(params, "cli-probe-approval-hint", async () =>
      catalog(
        {
          memory: {
            serverName: "memory",
            launchSummary: process.execPath,
            toolCount: 1,
            codexApprovalMode: "auto",
          },
        },
        [
          {
            serverName: "memory",
            safeServerName: "memory",
            toolName: "create_entities",
            inputSchema: { type: "object" },
            fallbackDescription: "Create entities",
            codexAnnotations: {},
          },
        ],
      ),
    ),
  );

  expect(await runReport("probe", "memory")).toContain(
    "tools have no safety annotations; calls require approval in prompting session postures",
  );

  expect(await runReport("doctor", "memory", "--probe")).toContain(
    "tools have no safety annotations; calls require approval in prompting session postures",
  );
});

it("fails when removing an unknown MCP server", async () => {
  await expectFailure(
    `No MCP server named "missing" in ${configPath}. Run openclaw mcp list to see configured servers.`,
    "unset",
    "missing",
  );
});

it.each([true, false])(
  "only reports a nested MCP removal if the alias disappears (fallback: %s)",
  async (fallback) => {
    const outer = path.join(path.dirname(configPath), "defaults.json");
    const servers = path.join(path.dirname(configPath), "servers.json");
    const local = { command: process.execPath, args: ["local.mjs"] };
    const inherited = { command: "included-server" };
    const directive = { $include: "./servers.json" };
    await writeFixtureJson(outer, { logging: { level: "info" } });
    await writeFixtureJson(servers, fallback ? { local: inherited } : {});
    await writeFixtureJson(configPath, {
      $include: "./defaults.json",
      mcp: { servers: { ...directive, local } },
    });
    const bytes = () =>
      Promise.all([configPath, outer, servers].map((file) => fs.readFile(file, "utf8")));
    const before = await bytes();
    expect(await readServer("local")).toEqual(local);
    if (fallback) {
      await expect(mcp("unset", "local")).rejects.toMatchObject({
        code: "CONFIG_INCLUDE_OWNERSHIP",
      });
      expect(await bytes()).toEqual(before);
      expect(await readServer("local")).toEqual(local);
    } else {
      expect(await readJson("unset", "local")).toMatchObject({ removed: true });
      const after = await bytes();
      expect(after.slice(1)).toEqual(before.slice(1));
      expect(JSON.parse(after[0]!).mcp.servers).toEqual(directive);
      expect(await readJson("list")).toEqual({});
    }
  },
);

it("prints one JSON object when unsetting a server with --json", async () => {
  await setServer({ command: "node", args: ["server.mjs"] });
  mockLog.mockClear();
  await mcp("unset", "docs", "--json");
  expect(JSON.parse(lastLogLine())).toEqual({
    ok: true,
    name: "docs",
    path: configPath,
    removed: true,
  });
  expect(await readJson("list")).not.toHaveProperty("docs");
});

it("reports the trimmed stored name when unsetting a padded name with --json", async () => {
  await setServer({ command: "node", args: ["server.mjs"] }, "docs");
  mockLog.mockClear();
  await mcp("unset", "  docs  ", "--json");
  expect(JSON.parse(lastLogLine())).toEqual({
    ok: true,
    name: "docs",
    path: configPath,
    removed: true,
  });
  expect(await readJson("list")).not.toHaveProperty("docs");
});

it("routes unset --json failures to the JSON envelope", async () => {
  const failure = await readJsonFailure("unset", "missing");
  expect(failure).toMatchObject({
    ok: false,
    error: {
      type: "cli_error",
      message: `No MCP server named "missing" in ${configPath}. Run openclaw mcp list to see configured servers.`,
    },
  });
});

it("starts the channel bridge with parsed serve options", async () => {
  const tokenFile = path.join(workspaceDir, "gateway.token");
  await fs.writeFile(tokenFile, "secret-token\n", "utf-8");
  await mcp(
    "serve",
    ...flags({
      "--url": "ws://127.0.0.1:18789",
      "--token-file": tokenFile,
      "--claude-channel-mode": "on",
      "--verbose": true,
    }),
  );
  expect(serveOpenClawChannelMcp).toHaveBeenCalledWith({
    gatewayUrl: "ws://127.0.0.1:18789",
    gatewayToken: "secret-token",
    gatewayPassword: undefined,
    claudeChannelMode: "on",
    verbose: true,
  });
});

it("reports serve flag errors as-is and start failures with one hint period", async () => {
  const modeError = 'Invalid --claude-channel-mode value. Use "auto", "on", or "off".';
  await expectFailure(modeError, "serve", "--claude-channel-mode", "bad");
  serveOpenClawChannelMcp.mockRejectedValueOnce(new Error("gateway closed (1006)."));
  await expectFailure(
    "MCP server failed to start: gateway closed (1006). Run openclaw gateway status --deep --require-rpc to inspect Gateway health.",
    "serve",
  );
});

it.skipIf(process.platform === "win32")(
  "explains how to disambiguate a macOS stdio trace target",
  async () => {
    const root = path.dirname(configPath);
    const bins = [path.join(root, "bin-a"), path.join(root, "bin-b")];
    for (const dir of bins) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "trace-probe"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    await writeMcpServers({
      local: { command: "trace-probe", env: { PATH: bins.join(path.delimiter) } },
    });
    const failure = await withMockedPlatform("darwin", () =>
      readJsonFailure("show", "local", "--trace-target"),
    );
    expect(failure).toMatchObject({
      error: { message: expect.stringMatching(/multiple executables.*absolute path/i) },
    });
    expect(JSON.stringify(failure)).not.toContain(root);
  },
);

it.each([
  { command: "docker", args: ["run", "--rm", "-i", "example/mcp"] },
  { command: "docker", args: ["--context", "default", "run", "--rm", "-i", "example/mcp"] },
  { command: "sh", args: ["-c", "exec docker --context default run --rm -i example/mcp"] },
])(
  "explains why Docker MCP launches have no automatic trace target: $command $args",
  async (local) => {
    await writeMcpServers({ local });
    const message =
      "Docker MCP launches cannot share trace context automatically. Local MCP spans are still available.";
    await expectFailure(message, "show", "local", "--trace-target");
    expect(await readJsonFailure("show", "local", "--trace-target")).toMatchObject({
      error: { message },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "explains the Docker trace exclusion for an executable alias",
  async () => {
    const cwd = path.dirname(configPath);
    const docker = path.join(cwd, "docker");
    const command = path.join(cwd, "mcp-server");
    await writeExecutable(docker);
    await fs.symlink(docker, command);
    await writeMcpServers({ local: { command, args: ["run", "-i", "example/mcp"] } });
    const failure = await readJsonFailure("show", "local", "--trace-target");
    expect(failure).toMatchObject({
      error: { message: expect.stringMatching(/Docker.*local MCP spans/i) },
    });
    expect(JSON.stringify(failure)).not.toContain(cwd);
  },
);

it.each(["probe.cmd", "probe.bat", "probe.js", "npm"])(
  "explains the Windows trace-sharing exclusion for %s",
  async (name) => {
    const cwd = path.dirname(configPath);
    const command = path.join(cwd, name);
    await fs.writeFile(name === "npm" ? command + ".cmd" : command, "", { mode: 0o755 });
    await writeMcpServers({ local: { cwd, command } });
    const message =
      "Windows command wrappers and script entrypoints cannot share trace context automatically. Local MCP spans are still available.";
    await withMockedPlatform("win32", async () => {
      await expectFailure(message, "show", "local", "--trace-target");
      expect(await readJsonFailure("show", "local", "--trace-target")).toMatchObject({
        error: { message },
      });
    });
  },
);

it.runIf(Boolean(process.versions.bun))(
  "asks for an explicit Windows path when runtimes disagree",
  async () => {
    const cwd = path.dirname(configPath);
    const command = ".\\probe";
    for (const suffix of [".com", ".exe"]) {
      await fs.writeFile(path.resolve(cwd, command + suffix), "", { mode: 0o755 });
    }
    await writeMcpServers({ local: { command, cwd, env: { PATH: cwd } } });
    const failure = await withMockedPlatform("win32", () =>
      readJsonFailure("show", "local", "--trace-target"),
    );
    expect(failure).toMatchObject({
      error: { message: expect.stringMatching(/Windows.*absolute path.*extension/i) },
    });
    expect(JSON.stringify(failure)).not.toContain(cwd);
  },
);

it("asks for an absolute working directory for Windows trace sharing", async () => {
  await writeMcpServers({ local: { command: process.execPath, cwd: "tools" } });
  const failure = await withMockedPlatform("win32", () =>
    readJsonFailure("show", "local", "--trace-target"),
  );
  expect(failure).toMatchObject({
    error: {
      message: expect.stringMatching(/Windows.*absolute working directory.*local MCP spans/i),
    },
  });
});

it("does not call an unclassified shell launch a Docker container", async () => {
  await writeMcpServers({ local: { command: "sh", args: ["-c", "exec ./docker-tools"] } });
  const failure = await readJsonFailure("show", "local", "--trace-target");
  expect(failure).toMatchObject({
    error: { message: expect.stringMatching(/shell.*local MCP spans/i) },
  });
  expect(JSON.stringify(failure)).not.toMatch(/docker|doctor/i);
});

it.skipIf(process.platform === "win32").each(["linux", "darwin", "openbsd"] as const)(
  "directs %s script launches to an explicit interpreter without running them",
  async (platform) =>
    withMockedPlatform(platform, async () => {
      const cwd = path.dirname(configPath);
      const name = "trace-script";
      const script = path.join(cwd, name);
      const header = platform === "openbsd" ? "" : "#!/bin/sh\n";
      await fs.writeFile(script, header + ': > "$0.started"\n', { mode: 0o755 });
      await writeMcpServers({
        absolute: { command: script, cwd },
        relative: { command: "./" + name, cwd },
        bare: { command: name, env: { PATH: cwd } },
        explicit: { command: "/bin/sh", args: [script], cwd },
      });
      for (const server of ["absolute", "relative", "bare"]) {
        mockLog.mockClear();
        const failure = await readJsonFailure("show", server, "--trace-target");
        expect(failure).toMatchObject({
          error: { message: expect.stringMatching(/interpreter.*command.*script.*args/i) },
        });
        expect(JSON.stringify(failure)).not.toContain(script);
      }
      await expect(mcp("show", "absolute", "--trace-target")).rejects.toMatchObject({ code: 1 });
      expect(mockError).toHaveBeenCalledWith(
        expect.stringMatching(/interpreter.*command.*script.*args/i),
      );
      expect(await readJson("show", "explicit", "--trace-target")).toMatch(/^stdio:[a-f0-9]{64}$/);
      await expect(fs.stat(script + ".started")).rejects.toMatchObject({ code: "ENOENT" });
    }),
);

it.skipIf(process.platform === "win32").each([
  ["darwin", "env"],
  ["darwin", "genv"],
  ["win32", "env.exe"],
] as const)(
  "directs %s %s launches to the actual executable for trace sharing",
  async (platform, name) => {
    const command = path.join(path.dirname(configPath), name);
    await fs.copyFile("/usr/bin/env", command);
    await writeMcpServers({ local: { command, args: ["node", "server.mjs"] } });
    const failure = await withMockedPlatform(platform, () =>
      readJsonFailure("show", "local", "--trace-target"),
    );
    expect(failure.error.message).toMatch(/env.*absolute path.*command.*local MCP spans/i);
    await setServer({ command: process.execPath, args: ["server.mjs"] }, "local");
    expect(await readJson("show", "local", "--trace-target")).toMatch(/^stdio:[a-f0-9]{64}$/);
  },
);

it("asks for a name when showing a trace target", async () => {
  expect(await readJsonFailure("show", "--trace-target")).toMatchObject({
    error: { message: expect.stringContaining("openclaw mcp show <name> --trace-target") },
  });
});

it("emits one JSON failure for an unknown server in show", async () => {
  expect(await readJsonFailure("show", "missing")).toMatchObject({
    ok: false,
    error: {
      type: "cli_error",
      message: expect.stringContaining('No MCP server named "missing"'),
    },
  });
  expect(mockError).not.toHaveBeenCalled();
});

it("rejects an empty server name instead of probing all servers", async () => {
  expect(await readJsonFailure("probe", "")).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("MCP server name must not be empty") },
  });
});

it("looks up a saved two-space server name exactly", async () => {
  const server = { command: "node", args: ["pair.mjs"] };
  await writeMcpServers({ "  ": server, other: { command: "other" } });
  expect(await readJson("show", "  ")).toEqual(server);
});

it("emits one JSON failure for invalid config in probe", async () => {
  await fs.writeFile(path.join(home, ".openclaw", "openclaw.json"), "{ invalid");
  expect(await readJsonFailure("probe")).toEqual({
    ok: false,
    error: {
      type: "cli_error",
      message: "Config file is invalid; fix it before using MCP config commands.",
    },
  });
});

it("reports directories and continues past them on PATH", async () => {
  const serverDir = path.join(workspaceDir, "docs-mcp-repo");
  const shadowDir = path.join(workspaceDir, "shadow");
  const binDir = path.join(workspaceDir, "bin");
  await fs.mkdir(serverDir, { recursive: true });
  await fs.mkdir(path.join(shadowDir, "docs-mcp"), { recursive: true });
  await writeExecutable(path.join(binDir, "docs-mcp"));
  const servers = {
    "explicit-dir": { command: serverDir },
    "path-dir-only": { command: "docs-mcp", env: { PATH: shadowDir } },
    "path-dir-then-file": {
      command: "docs-mcp",
      env: { PATH: [shadowDir, binDir].join(path.delimiter) },
    },
  };
  for (const [name, server] of Object.entries(servers)) {
    await setServer(server, name);
  }
  mockLog.mockClear();

  await expect(mcp("doctor", "--json")).rejects.toMatchObject({ code: 1 });

  expect(JSON.parse(lastLogLine())).toMatchObject({
    ok: false,
    servers: [
      missingExecutable(serverDir, "explicit-dir"),
      missingExecutable("docs-mcp", "path-dir-only"),
      { name: "path-dir-then-file", ok: true, issues: [] },
    ],
  });
});

it("emits one JSON success object for mcp set --json", async () => {
  await mcp("set", "browse", '{"command":"node","args":["server.mjs"]}', "--json");
  expect(mockLog).toHaveBeenCalledTimes(1);
  expect(JSON.parse(lastLogLine())).toMatchObject({
    ok: true,
    name: "browse",
    path: expect.stringContaining("openclaw.json"),
  });
  expect(mockError).not.toHaveBeenCalled();
  expect(await readServer("browse")).toEqual({ command: "node", args: ["server.mjs"] });
});

it("emits one JSON failure for invalid mcp set --json input", async () => {
  expect(await readJsonFailure("set", "browse", "{ invalid")).toMatchObject({
    ok: false,
    error: { type: "cli_error", message: expect.any(String) },
  });
  expect(mockError).not.toHaveBeenCalled();
});
