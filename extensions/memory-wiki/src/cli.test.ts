import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Command } from "commander";
import { AsyncWorkScope } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatGptImportResult, ChatGptRollbackResult } from "./chatgpt-import.js";
import { registerWikiCli } from "./cli.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import type { RootMoveHooks } from "./guarded-root.test-support.js";
import { parseWikiMarkdown } from "./markdown.js";
import {
  renderMemoryWikiStatus,
  type MemoryWikiDoctorReport,
  type MemoryWikiStatus,
} from "./status.js";
import { createChatGptConversation, createMemoryWikiTestHarness } from "./test-helpers.js";

const gatewayCall = vi.hoisted(() => vi.fn());
const afterCompileHook = vi.hoisted<{ run?: () => Promise<void> }>(() => ({}));

const afterMoveHook = vi.hoisted(() => ({ run: undefined as RootMoveHooks["afterMove"] }));

// mock-isolation: Capture CLI requests without connecting to an operator Gateway.
vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({
  callGatewayFromCli: gatewayCall,
}));

vi.mock("openclaw/plugin-sdk/security-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/security-runtime")>();
  const { observeRootMoves } = await import("./guarded-root.test-support.js");
  return {
    ...actual,
    root: async (...args: Parameters<typeof actual.root>) =>
      observeRootMoves(await actual.root(...args), {
        afterMove: (from, to) => afterMoveHook.run?.(from, to),
      }),
  };
});

vi.mock("./compile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compile.js")>();
  return {
    ...actual,
    compileMemoryWikiVault: async (
      ...args: Parameters<typeof actual.compileMemoryWikiVault>
    ): ReturnType<typeof actual.compileMemoryWikiVault> => {
      const result = await actual.compileMemoryWikiVault(...args);
      await afterCompileHook.run?.();
      return result;
    },
  };
});

const { createVault } = createMemoryWikiTestHarness();
let stdoutWrite: ReturnType<typeof vi.fn>;
const synthesisArgs = ["apply", "synthesis", "CLI Alpha", "--body", "Alpha from CLI."];
const assistantReply = "Noted. I will keep travel options close to the airport.";
const warnings = (message: string): MemoryWikiStatus["warnings"] => [
  { code: "bridge-artifacts-missing", message },
];

const emptyBridgeImport = {
  importedCount: 0,
  updatedCount: 0,
  skippedCount: 0,
  removedCount: 0,
  artifactCount: 0,
  workspaces: 0,
  pagePaths: [],
  indexesRefreshed: false,
  indexUpdatedFiles: [],
  indexRefreshReason: "no-import-changes",
};

async function withFifoWriter(
  file: string,
  contents: string | undefined,
  check: () => Promise<void>,
) {
  const script =
    contents === undefined
      ? "const fs = require('node:fs'); fs.open(process.argv[1], 'w', (error, fd) => { if (error) throw error; fs.closeSync(fd); });"
      : "require('node:fs').writeFileSync(process.argv[1], process.argv[2])";
  const writer = spawn(
    process.execPath,
    ["-e", script, file, ...(contents === undefined ? [] : [contents])],
    { stdio: "ignore" },
  );
  const exited = new Promise<void>((resolve, reject) => {
    writer.once("error", reject);
    writer.once("close", () => resolve());
  });
  try {
    await check();
  } finally {
    writer.kill("SIGKILL");
    await exited;
  }
}

describe("memory-wiki cli", () => {
  beforeEach(() => {
    gatewayCall.mockReset();
    stdoutWrite = vi.fn(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(
      stdoutWrite as unknown as typeof process.stdout.write,
    );
    process.exitCode = undefined;
  });

  afterEach(() => {
    afterCompileHook.run = undefined;
    afterMoveHook.run = undefined;
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  function createProgram(
    config: ResolvedMemoryWikiConfig,
    appConfig?: OpenClawConfig,
    positional = false,
    writeErr: (text: string) => void = () => {},
  ) {
    const program = new Command().name("test").exitOverride();
    program.configureOutput({ writeErr, writeOut: () => {} });
    if (positional) {
      program.enablePositionalOptions();
    }
    registerWikiCli(program, { config, getAppConfig: () => appConfig });
    return program;
  }

  async function runChatGptImport(
    config: ResolvedMemoryWikiConfig,
    exportDir: string,
    ...flags: string[]
  ): Promise<ChatGptImportResult> {
    return JSON.parse(
      await runWiki(config, ["chatgpt", "import", "--export", exportDir, ...flags, "--json"]),
    );
  }

  const createBridgeCliVault = () =>
    createCliVault({
      config: { vaultMode: "bridge", bridge: { enabled: true, readMemoryArtifacts: true } },
      initialize: true,
    });

  async function runWiki(
    config: ResolvedMemoryWikiConfig,
    args: string[],
    appConfig?: OpenClawConfig,
    positional = false,
  ): Promise<string> {
    stdoutWrite.mockClear();
    const program = createProgram(config, appConfig, positional);
    await program.parseAsync(["wiki", ...args], { from: "user" });
    return stdoutWrite.mock.calls.map(([chunk]) => String(chunk)).join("");
  }

  async function createCliVault(options?: Parameters<typeof createVault>[0]) {
    const vault = await createVault(options);
    const run = (...args: string[]) => runWiki(vault.config, args);
    const json = async <T>(...args: string[]): Promise<T> =>
      JSON.parse(await run(...args, "--json"));
    return { ...vault, run, json };
  }

  async function updateExportReply(exportDir: string, reply: string) {
    const filePath = path.join(exportDir, "conversations.json");
    const json = await fs.readFile(filePath, "utf8");
    await fs.writeFile(filePath, json.replace(assistantReply, reply), "utf8");
  }

  async function createChatGptVault(
    conversationOverrides: Partial<ReturnType<typeof createChatGptConversation>> = {},
  ) {
    const vault = await createCliVault({ initialize: true });
    const exportDir = path.join(vault.rootDir, "chatgpt-export");
    const conversation = {
      ...createChatGptConversation("I prefer aisle seats", assistantReply),
      ...conversationOverrides,
    };
    await vault.write("chatgpt-export/conversations.json", JSON.stringify([conversation]));
    return {
      ...vault,
      exportDir,
      import: (...flags: string[]) => runChatGptImport(vault.config, exportDir, ...flags),
      rollback: (id: string) => vault.json<ChatGptRollbackResult>("chatgpt", "rollback", id),
      sourcePath: async () =>
        path.join(vault.rootDir, "sources", await findImportedSourceFile(vault.rootDir)),
    };
  }

  async function findImportedSourceFile(rootDir: string): Promise<string> {
    return expectDefined(
      (await fs.readdir(path.join(rootDir, "sources"))).find((entry) => entry !== "index.md"),
      "imported ChatGPT source file",
    );
  }

  function createGatewayStatus(config: {
    agentId?: string;
    vault: { path: string; scope?: MemoryWikiStatus["vaultScope"] };
    bridge: MemoryWikiStatus["bridge"];
  }): MemoryWikiStatus {
    return {
      vaultScope: config.vault.scope ?? "global",
      agentId: config.agentId ?? null,
      vaultMode: "bridge",
      renderMode: "native",
      vaultPath: config.vault.path,
      vaultExists: true,
      bridge: config.bridge,
      bridgePublicArtifactCount: 2,
      obsidianCli: { enabled: false, requested: false, available: false, command: null },
      unsafeLocal: { allowPrivateMemoryCoreAccess: false, pathCount: 0 },
      pageCounts: { source: 0, entity: 0, concept: 0, synthesis: 0, report: 0 },
      sourceCounts: { native: 0, bridge: 0, bridgeEvents: 0, unsafeLocal: 0, other: 0 },
      warnings: [],
    };
  }

  it("prefers inline --body and writes a synthesis page", async () => {
    const { rootDir, run, read } = await createCliVault();

    await run(
      ...synthesisArgs,
      "--body-file",
      path.join(rootDir, "missing-body.txt"),
      "--source-id",
      "source.alpha",
      "--source-id",
      "source.beta",
    );

    const page = await read("syntheses/cli-alpha.md");
    expect(page).toContain("Alpha from CLI.");
    expect(page).toContain("source.alpha");
    await expect(read("index.md")).resolves.toContain("[CLI Alpha](syntheses/cli-alpha.md)");
  });

  it.skipIf(process.platform === "win32").each([false, true])(
    "rejects FIFO --body-file before changing synthesis (symlink: %s)",
    async (symlink) => {
      const { rootDir, run, read } = await createCliVault();
      const args = ["apply", "synthesis", "Good", "--source-id", "src.manual"];
      await run(...args, "--body", "Keep this summary.");
      const before = await read("syntheses/good.md");
      const fifo = path.join(rootDir, "body.fifo");
      execFileSync("mkfifo", [fifo]);
      const input = symlink ? path.join(rootDir, "body-link.fifo") : fifo;
      if (symlink) {
        await fs.symlink(fifo, input);
      }
      await withFifoWriter(fifo, undefined, async () => {
        await expect(run(...args, "--body-file", input)).rejects.toThrow(
          `wiki apply synthesis --body-file could not be read: ${input}. path must be a regular file. Supply a regular UTF-8 file (or use --body), then retry.`,
        );
        expect(await read("syntheses/good.md")).toBe(before);
        expect((await fs.lstat(fifo)).isFIFO()).toBe(true);
        if (symlink) {
          expect((await fs.lstat(input)).isSymbolicLink()).toBe(true);
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads a symlinked UTF-8 --body-file larger than one MiB without truncating",
    async () => {
      const { rootDir, run, read, write } = await createCliVault();
      const body = `Café 😀 ${"x".repeat(1_048_576)} end.`;
      await write("body.txt", body);
      const input = path.join(rootDir, "body-link.txt");
      await fs.symlink("body.txt", input);

      await run("apply", "synthesis", "Large", "--source-id", "src.manual", "--body-file", input);

      expect(await read("syntheses/large.md")).toContain(body);
      expect((await fs.lstat(input)).isSymbolicLink()).toBe(true);
    },
  );

  it.each([
    ["denied", "Replacement summary."],
    ["empty", "  \n\n"],
    ["UTF-8", Buffer.from([0x43, 0x61, 0x66, 0xe9])],
  ])("rejects %s body files without changing synthesis", async (kind, body) => {
    const { run, read, write } = await createCliVault();
    const args = ["apply", "synthesis", "Good", "--source-id", "src.manual"];
    await run(...args, "--body", "Real summary v1");
    const before = await read("syntheses/good.md");
    expect(before).toContain("Real summary v1");
    const input = await write("body.txt", body);
    const denied = Object.assign(new Error("Body file read denied"), { code: "EACCES" });
    if (kind === "denied") {
      const bodyPath = await fs.realpath(input);
      const realOpen = fs.open;
      vi.spyOn(fs, "open").mockImplementation((file, flags, mode) =>
        file === bodyPath ? Promise.reject(denied) : realOpen(file, flags, mode),
      );
    }
    const pending = run(...args, "--body-file", input);
    if (kind === "denied") {
      await expect(pending).rejects.toBe(denied);
    } else {
      await expect(pending).rejects.toThrow(
        kind === "empty" ? /body-file is empty/ : /must be valid UTF-8/,
      );
    }
    expect(await read("syntheses/good.md")).toBe(before);
  });

  it("forwards --agent through every bridge Gateway call and stops interrupted reads", async () => {
    const { config } = await createCliVault({
      config: {
        vaultMode: "bridge",
        vault: { scope: "agent" },
        bridge: { enabled: true, readMemoryArtifacts: true },
      },
    });
    const appConfig = { agents: { entries: { support: {}, marketing: {} } } };
    const status = createGatewayStatus(config);
    const report: MemoryWikiDoctorReport = { healthy: false, warningCount: 1, status, fixes: [] };
    gatewayCall.mockResolvedValueOnce(emptyBridgeImport);
    await runWiki(config, ["--agent", "marketing", "bridge", "import", "--json"], appConfig);
    for (const command of ["status", "doctor"]) {
      const work = new AsyncWorkScope();
      gatewayCall.mockImplementationOnce(async () => {
        work.beginClose();
        return command === "status" ? status : report;
      });
      const args = ["--agent", "marketing", command, "--json"];
      await expect(work.run(() => runWiki(config, args, appConfig))).resolves.toBe("");
    }

    const signal = expect.objectContaining({ aborted: true });
    expect(gatewayCall.mock.calls).toEqual([
      ["wiki.bridge.import", { timeout: "30000" }, { agentId: "marketing" }, { progress: false }],
      ["wiki.status", { timeout: "30000" }, { agentId: "marketing" }, { progress: false, signal }],
      ["wiki.doctor", { timeout: "30000" }, { agentId: "marketing" }, { progress: false, signal }],
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("registers OKF import and searches imported concepts", async () => {
    const { rootDir, json, write } = await createCliVault();
    const bundlePath = path.join(rootDir, "okf-bundle");
    await write("okf-bundle/index.md", "# Sales OKF\n");
    await write(
      "okf-bundle/tables/orders.md",
      "---\ntype: BigQuery Table\ntitle: Orders\n---\nOne row per completed order.\n",
    );

    const importResult = await json<{
      importedCount: number;
      pagePaths: string[];
    }>("okf", "import", bundlePath);
    expect(importResult.importedCount).toBe(1);
    expect(importResult.pagePaths).toEqual([
      expect.stringMatching(/^concepts\/okf-okf-bundle-[0-9a-f]{8}-tables-orders-/),
    ]);

    const searchResults = await json<Array<{ title: string }>>("search", "completed order");
    expect(searchResults.map(({ title }) => title)).toContain("Orders");
  });

  it.each([
    [[...synthesisArgs, "--source-id", "source.alpha"], "--confidence", "Infinity"],
    [["apply", "metadata", "entity.alpha"], "--confidence", "1.5"],
    [["apply", "metadata", "entity.alpha"], "--confidence", "1e-1"],
    [["search", "alpha"], "--max-results", "0x10"],
    [["get", "entity.alpha"], "--from", "1e2"],
    [["get", "entity.alpha"], "--lines", "1.5"],
  ] as const)("rejects %j %s=%s before dispatch", async (command, flag, value) => {
    const { config } = await createCliVault();
    const program = createProgram(config);
    const range = flag === "--confidence" ? "a number between 0 and 1" : "a positive integer";
    await expect(
      program.parseAsync(["wiki", ...command, flag, value], { from: "user" }),
    ).rejects.toThrow(`${flag} must be ${range}.`);
  });

  it("reports invalid search backends through Commander before dispatch", async () => {
    const { config } = await createCliVault({ initialize: false });
    const writeErr = vi.fn();
    const program = createProgram(config, undefined, false, writeErr);

    await expect(
      program.parseAsync(["wiki", "search", "alpha", "--backend", "bogus"], { from: "user" }),
    ).rejects.toMatchObject({
      name: "CommanderError",
      code: "commander.invalidArgument",
      exitCode: 1,
    });
    expect(writeErr.mock.calls.flat().join("")).toContain("Invalid backend: bogus");
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it("accepts signed and zero-padded wiki get line options", async () => {
    const { run, write } = await createCliVault();
    await write("syntheses/cli-lines.md", "# CLI Lines\n\nfirst\nsecond\n");

    await run("get", "syntheses/cli-lines.md", "--from", "+01", "--lines", "02");
  });

  it("applies CLI metadata options", async () => {
    const { run, write, read } = await createCliVault();
    await write(
      "entities/alpha.md",
      "---\npageType: entity\nid: entity.alpha\ntitle: Alpha\nsourceIds: [source.old]\nconfidence: 0.2\n---\n# Alpha\n",
    );

    await run(
      "apply",
      "metadata",
      "entity.alpha",
      "--source-id",
      "source.new",
      "--contradiction",
      "Conflicts with source.beta",
      "--question",
      "Still active?",
      "--status",
      "review",
      "--clear-confidence",
    );

    const parsed = parseWikiMarkdown(await read("entities/alpha.md"));
    expect(parsed.frontmatter).toMatchObject({
      sourceIds: ["source.new"],
      contradictions: ["Conflicts with source.beta"],
      questions: ["Still active?"],
      status: "review",
    });
    expect(parsed.frontmatter).not.toHaveProperty("confidence");
  });

  it("runs wiki doctor and sets a non-zero exit code when warnings exist", async () => {
    const { rootDir, run } = await createCliVault({
      config: { vaultMode: "bridge", bridge: { enabled: false } },
    });
    await fs.rm(rootDir, { recursive: true, force: true });

    await run("doctor", "--json");

    expect(process.exitCode).toBe(1);
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it("sanitizes gateway status text output without changing JSON output", async () => {
    const { config } = await createBridgeCliVault();
    const unsafeStatus = createGatewayStatus({
      ...config,
      vault: { path: "\u001B[2J/tmp/wiki\nforged prompt\u202E" },
    });
    unsafeStatus.warnings = warnings("missing artifacts\r\nfake success\u001B[31m\u202E");
    gatewayCall.mockResolvedValueOnce(unsafeStatus);

    const renderedText = await runWiki(config, ["status"]);
    expect(renderedText).not.toContain("\u001B");
    expect(renderedText).not.toContain("\u202E");
    expect(renderedText).toContain("(/tmp/wiki forged prompt)");
    expect(renderedText).toContain("- missing artifacts fake success");

    gatewayCall.mockResolvedValueOnce(unsafeStatus);

    const renderedJson = await runWiki(config, ["status", "--json"]);
    expect(renderedJson).not.toContain("\u001B");
    expect(renderedJson).not.toContain("\u202E");
    expect(renderedJson).not.toContain("\r");
    expect(renderedJson).toContain("\\u001b[2J/tmp/wiki\\nforged prompt\\u202e");
    expect(renderedJson).toContain("missing artifacts\\r\\nfake success\\u001b[31m\\u202e");

    const parsed = JSON.parse(renderedJson) as MemoryWikiStatus;
    expect(parsed.vaultPath).toBe("\u001B[2J/tmp/wiki\nforged prompt\u202E");
    expect(parsed.warnings[0]?.message).toBe("missing artifacts\r\nfake success\u001B[31m\u202E");
  });

  it("rejects oversized gateway strings before rendering", async () => {
    const { config } = await createBridgeCliVault();
    const status = createGatewayStatus(config);
    status.warnings = warnings("x".repeat(10_001));
    gatewayCall.mockResolvedValueOnce(status);

    await expect(runWiki(config, ["status"])).rejects.toThrow(
      "Invalid Gateway response for wiki.status.",
    );
  });

  it("truncates gateway status text output without splitting surrogate pairs", async () => {
    const { config } = await createBridgeCliVault();
    const status = createGatewayStatus(config);
    const warningWithoutMessage = renderMemoryWikiStatus({
      ...status,
      warnings: warnings(""),
    });
    const warningPrefix = "x".repeat(1_999 - warningWithoutMessage.length);
    status.warnings = warnings(`${warningPrefix}\u{1F600}tail`);
    const renderedStatus = renderMemoryWikiStatus(status);
    expect(renderedStatus.charCodeAt(1_999)).toBe(0xd83d);
    expect(renderedStatus.charCodeAt(2_000)).toBe(0xde00);
    gatewayCall.mockResolvedValueOnce(status);

    const renderedText = await runWiki(config, ["status"]);
    const truncationMarker = "... [truncated]\n";
    expect(renderedText.length).toBeLessThanOrEqual(2_000 + truncationMarker.length);
    expect(renderedText.length).toBeGreaterThan(1_990 + truncationMarker.length);
    expect(renderedText.endsWith(truncationMarker)).toBe(true);
    expect(renderedText).not.toContain("\ud83d");
    expect(Buffer.from(renderedText).includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
    expect(renderedText).not.toContain("tail");
  });

  it("routes active bridge imports through the gateway and keeps disabled bridge imports local", async () => {
    const active = await createBridgeCliVault();
    gatewayCall.mockResolvedValueOnce({
      ...emptyBridgeImport,
      importedCount: 1,
      artifactCount: 1,
      workspaces: 1,
      pagePaths: ["sources/bridge-alpha.md"],
      indexesRefreshed: true,
      indexUpdatedFiles: ["index.md"],
      indexRefreshReason: "import-changed",
    });

    const activeResult = await active.json<{ importedCount: number }>("bridge", "import");

    expect(activeResult.importedCount).toBe(1);
    expect(gatewayCall.mock.calls[0]?.[2]).toBeUndefined();

    gatewayCall.mockClear();
    const disabled = await createCliVault({
      config: { vaultMode: "bridge", bridge: { enabled: false } },
    });

    const disabledResult = await disabled.json<{ artifactCount: number }>("bridge", "import");

    expect(disabledResult.artifactCount).toBe(0);
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it.each([
    { envelope: false, corruption: "UTF-8" },
    { envelope: true, corruption: "UTF-8" },
    { envelope: false, corruption: "JSON" },
    { envelope: true, corruption: "JSON" },
    { envelope: true, corruption: "missing" },
  ])(
    "rejects malformed ChatGPT exports (envelope: $envelope, corruption: $corruption)",
    async ({ envelope, corruption }) => {
      const { rootDir, config, exportDir } = await createChatGptVault();
      const exportPath = path.join(exportDir, "conversations.json");
      const conversations = JSON.parse(await fs.readFile(exportPath, "utf8")) as Array<{
        title: string;
      }>;
      expectDefined(conversations[0], "export conversation").title = "Café 🤖 �";
      const serialized = JSON.stringify(envelope ? { conversations } : conversations);
      await fs.writeFile(exportPath, serialized);
      const args = ["chatgpt", "import", "--export", exportDir, "--json"];
      const seed = JSON.parse(await runWiki(config, args)) as { createdCount: number };
      expect(seed.createdCount).toBe(1);
      const sourcePath = path.join(rootDir, "sources", await findImportedSourceFile(rootDir));
      const before = await fs.readFile(sourcePath, "utf8");
      expect(before).toContain("Café 🤖 �");
      const raw =
        corruption === "missing"
          ? undefined
          : Buffer.from(corruption === "UTF-8" ? serialized : serialized.slice(0, -1));
      if (corruption === "missing") {
        await fs.unlink(exportPath);
      } else if (corruption === "UTF-8") {
        raw![raw!.indexOf(Buffer.from("Café"))] = 0xff;
      }
      if (raw) {
        await fs.writeFile(exportPath, raw);
      }
      const inboxPath = path.join(rootDir, "inbox.md");
      await fs.unlink(inboxPath);
      await expect(runWiki(config, args)).rejects.toThrow(
        corruption === "missing"
          ? `ChatGPT export directory is missing conversations.json: ${exportDir}. Unzip the export and pass --export the folder that contains conversations.json, then retry the import.`
          : `ChatGPT conversations export ${corruption === "UTF-8" ? "must be valid UTF-8" : "is not valid JSON"}: ${exportPath}. Download a fresh ChatGPT export and retry the import.`,
      );
      expect(await fs.readFile(sourcePath, "utf8")).toBe(before);
      if (raw) {
        expect(await fs.readFile(exportPath)).toEqual(raw);
      }
      await expect(fs.access(inboxPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("imports out-of-range ChatGPT timestamps with dry-run, apply, and rollback", async () => {
    const vault = await createChatGptVault({ update_time: 9_000_000_000_000 });
    const { rootDir } = vault;

    const dryRun = await vault.import("--dry-run");
    expect(dryRun).toMatchObject({ dryRun: true, createdCount: 1 });
    await expect(fs.readdir(path.join(rootDir, "sources"))).resolves.toStrictEqual([]);

    const applied = await vault.import();
    expect(applied.runId).toMatch(/^chatgpt-[a-f0-9]{12}$/u);
    expect(applied.createdCount).toBe(1);
    await expect(
      fs.stat(path.join(rootDir, ".openclaw-wiki", "import-runs", `${applied.runId ?? ""}.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const pageContent = await fs.readFile(await vault.sourcePath(), "utf8");
    expect(pageContent).toContain("ChatGPT Export: Travel preference check");
    expect(pageContent).toContain("I prefer aisle seats");
    expect(pageContent).toContain("Preference signals:");
    expect(pageContent).toContain("- Created: 2024-04-06T00:26:40.000Z");
    expect(pageContent).toContain("- Updated: 2024-04-06T00:26:40.000Z");

    const secondDryRun = await vault.import("--dry-run");
    expect(secondDryRun).toMatchObject({ createdCount: 0, updatedCount: 0, skippedCount: 1 });
    const rollback = await vault.rollback(expectDefined(applied.runId, "import runId"));
    expect(rollback.alreadyRolledBack).toBe(false);
    expect(rollback.preservedPaths).toStrictEqual([]);
    await expect(
      fs
        .readdir(path.join(rootDir, "sources"))
        .then((entries) => entries.filter((entry) => entry !== "index.md")),
    ).resolves.toStrictEqual([]);
  });

  it.skipIf(process.platform === "win32").each(["export", "existing page"] as const)(
    "refuses a FIFO ChatGPT %s and releases the vault for a retry",
    async (input) => {
      const { rootDir, config, exportDir } = await createChatGptVault();
      const inputPath =
        input === "export"
          ? path.join(exportDir, "conversations.json")
          : path.join(rootDir, "sources/chatgpt-2024-04-06-123456781234123412341234567890ab.md");
      const contents =
        input === "export"
          ? await fs.readFile(inputPath, "utf8")
          : "# Existing page\n\n## Notes\n<!-- openclaw:human:start -->\nKeep my note.\n<!-- openclaw:human:end -->\n";
      if (input === "export") {
        await fs.unlink(inputPath);
      }
      execFileSync("mkfifo", [inputPath]);
      await withFifoWriter(inputPath, contents, async () => {
        await expect(runChatGptImport(config, exportDir, "--dry-run")).rejects.toThrow(
          "path must be a regular file",
        );
      });
      expect((await fs.lstat(inputPath)).isFIFO()).toBe(true);
      await fs.unlink(inputPath);
      if (input === "export") {
        await fs.writeFile(inputPath, contents);
      }
      const retried = await runChatGptImport(config, exportDir);
      expect(retried.createdCount).toBe(1);
      const page = await fs.readFile(
        path.join(rootDir, "sources", await findImportedSourceFile(rootDir)),
        "utf8",
      );
      expect(page).toContain("I prefer aisle seats");
    },
  );

  it.skipIf(process.platform === "win32")(
    "imports symlinked ChatGPT exports and previews symlinked pages with handwritten notes",
    async () => {
      const { rootDir, config, exportDir } = await createChatGptVault();
      const linkedExport = path.join(rootDir, "linked-conversations.json");
      await fs.symlink(path.join(exportDir, "conversations.json"), linkedExport);
      const applied = await runChatGptImport(config, linkedExport);
      expect(applied.createdCount).toBe(1);
      const pagePath = path.join(rootDir, "sources", await findImportedSourceFile(rootDir));
      const notes = (await fs.readFile(pagePath, "utf8")).replace(
        "<!-- openclaw:human:start -->\n<!-- openclaw:human:end -->",
        "<!-- openclaw:human:start -->\nKeep my handwritten note.\n<!-- openclaw:human:end -->",
      );
      const targetPath = path.join(exportDir, "source-page.md");
      await fs.writeFile(targetPath, notes);
      await fs.unlink(pagePath);
      await fs.symlink(targetPath, pagePath);

      const preview = await runChatGptImport(config, linkedExport, "--dry-run");

      expect(preview).toMatchObject({ createdCount: 0, updatedCount: 0, skippedCount: 1 });
      await expect(fs.readFile(targetPath, "utf8")).resolves.toBe(notes);
    },
  );

  it.each(["compile", "lint"])(
    "runs one compile cycle when `wiki %s` finds indexes missing after its source import",
    async (command) => {
      const { rootDir, config } = await createCliVault({ initialize: true });
      await fs.rm(path.join(rootDir, "index.md"), { force: true });

      const output = await runWiki(config, [command, "--json"]);

      const log = await fs.readFile(path.join(rootDir, ".openclaw-wiki", "log.jsonl"), "utf8");
      const cycles = log.split("\n").filter((line) => line.includes('"pageCounts"')).length;
      expect(cycles).toBe(1);
      if (command === "compile") {
        expect(JSON.parse(output).updatedFiles).toContain(path.join(rootDir, "index.md"));
      }
    },
  );

  it("preserves a user save after compile before the import run record is written", async () => {
    const vault = await createChatGptVault();
    let pagePath = "";
    let edited = "";
    afterCompileHook.run = async () => {
      if (pagePath) {
        return;
      }
      pagePath = await vault.sourcePath();
      edited = `${await fs.readFile(pagePath, "utf8")}\nUser save after compile.\n`;
      await fs.writeFile(pagePath, edited, "utf8");
    };

    const applied = await vault.import();
    afterCompileHook.run = undefined;
    const runId = expectDefined(applied.runId, "ChatGPT import runId");

    const rollback = await vault.rollback(runId);

    expect(pagePath).not.toBe("");
    await expect(fs.stat(pagePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(rollback.preservedPaths).toHaveLength(1);
    const preserved = expectDefined(rollback.preservedPaths[0], "preserved post-compile save");
    expect(preserved.path).toBe(`sources/${path.basename(pagePath)}`);
    await expect(vault.read(preserved.recoveryPath)).resolves.toBe(edited);
  });

  it("reports the rollback command when compilation fails after a ChatGPT import", async () => {
    const vault = await createChatGptVault();
    const { rootDir, exportDir } = vault;
    const firstApplied = await vault.import();
    const firstRunId = expectDefined(firstApplied.runId, "first ChatGPT import runId");
    const pagePath = await vault.sourcePath();
    const firstContent = await fs.readFile(pagePath, "utf8");

    const reportPath = path.join(rootDir, "reports", "stale-pages.md");
    const validReport = await fs.readFile(reportPath, "utf8");
    await fs.writeFile(reportPath, "---\nmalformed\n---\n# Stale Pages\n", "utf8");

    await updateExportReply(exportDir, "Updated: window seats now.");

    const importError = await vault.import().catch((error: unknown) => error);
    const message = importError instanceof Error ? importError.message : "";
    const failedRunId = message.match(/chatgpt-[a-f0-9]{12}/u)?.[0];
    expect(failedRunId).toBeDefined();
    expect(failedRunId).not.toBe(firstRunId);
    expect(message).toContain("changed source pages, but vault compilation failed");
    expect(message).toContain(`openclaw wiki chatgpt rollback ${failedRunId}`);
    await expect(fs.readFile(pagePath, "utf8")).resolves.not.toBe(firstContent);

    await fs.writeFile(reportPath, validReport, "utf8");
    const rollback = await vault.rollback(failedRunId!);
    expect(rollback.restoredCount).toBe(1);
    await expect(fs.readFile(pagePath, "utf8")).resolves.toBe(firstContent);
  });

  it("preserves a page recreated between the rollback move-aside and the snapshot restore", async () => {
    const vault = await createChatGptVault();
    const { rootDir, exportDir } = vault;
    await vault.import();
    const pagePath = await vault.sourcePath();
    const firstImportContent = await fs.readFile(pagePath, "utf8");

    await updateExportReply(exportDir, "Updated reply.");
    const secondApplied = await vault.import();
    const secondRunId = expectDefined(secondApplied.runId, "second ChatGPT import runId");

    const concurrentSave = "Concurrent editor save during rollback.\n";
    let recreated = false;
    const recoveryDestinations: string[] = [];
    const canonicalPagePath = await fs.realpath(pagePath);
    const recoveryRoot = path.join(
      await fs.realpath(rootDir),
      ".openclaw-wiki",
      "import-runs",
      secondRunId,
      "recovered",
    );
    afterMoveHook.run = async (from, to) => {
      if (
        from !== canonicalPagePath ||
        path.dirname(path.dirname(to)) !== recoveryRoot ||
        path.basename(to) !== "content"
      ) {
        return;
      }
      if (!recreated) {
        recreated = true;
        await fs.writeFile(from, concurrentSave, "utf8");
      }
      recoveryDestinations.push(to);
    };
    const rollback = await vault.rollback(secondRunId);
    afterMoveHook.run = undefined;

    expect(recreated).toBe(true);
    expect(recoveryDestinations).toHaveLength(2);
    expect(new Set(recoveryDestinations).size).toBe(2);
    expect(rollback.restoredCount).toBe(1);
    await expect(fs.readFile(pagePath, "utf8")).resolves.toBe(firstImportContent);
    expect(rollback.preservedPaths).toHaveLength(1);
    const preserved = expectDefined(rollback.preservedPaths[0], "preserved recreated page");
    expect(preserved.path).toBe(`sources/${path.basename(pagePath)}`);
    await expect(vault.read(preserved.recoveryPath)).resolves.toBe(concurrentSave);
  });

  describe("memory-wiki agent-scoped cli", () => {
    const appConfig = { agents: { entries: { support: {}, marketing: {} } } };

    it("gives actionable agent-selection guidance for a multi-agent roster", async () => {
      const { config } = await createCliVault({ config: { vault: { scope: "agent" } } });
      await expect(
        runWiki(config, ["apply", "metadata", "entity.alpha"], appConfig, true),
      ).rejects.toThrow(
        "No default memory-wiki agent is configured. Pass --agent <id>, or add an agent with `openclaw agents add`.",
      );
    });

    it("resolves agents.defaults.systemAgent for the default CLI agent", async () => {
      const { rootDir, config } = await createCliVault({ config: { vault: { scope: "agent" } } });
      const explicitOwnerConfig = {
        agents: {
          ownership: "explicit" as const,
          entries: { main: {}, ops: {} },
          defaults: { systemAgent: { agentId: "main" } },
        },
      } satisfies OpenClawConfig;

      await runWiki(config, ["init"], explicitOwnerConfig, true);
      const output = await runWiki(config, ["doctor"], explicitOwnerConfig, true);

      expect(output).toContain("Vault scope: agent (main)");
      expect(output).toContain(path.join(rootDir, "main"));
    });

    it("runs wiki doctor against explicitly selected agent-scoped vaults", async () => {
      const { rootDir, config } = await createCliVault({ config: { vault: { scope: "agent" } } });
      for (const agent of ["marketing", "support"]) {
        await runWiki(config, ["init", "--agent", agent], appConfig, true);
        const output = await runWiki(config, ["doctor", "--agent", agent], appConfig, true);
        expect(output).toContain("Wiki doctor: healthy");
        expect(output).toContain(`Vault scope: agent (${agent})`);
        expect(output).toContain(path.join(rootDir, agent));
      }
    });

    it("refuses an --agent value that would be rewritten to another agent", async () => {
      const { rootDir, config } = await createCliVault({ config: { vault: { scope: "agent" } } });
      const rosterConfig = { agents: { entries: { ...appConfig.agents.entries, "_ops-": {} } } };
      for (const [agent, vault] of [
        [" MARKETING ", "marketing"],
        ["_OPS-", "_ops"],
      ] as const) {
        const output = await runWiki(config, ["doctor", "--agent", agent], rosterConfig, true);
        expect(output).toContain(path.join(rootDir, vault));
      }
      await expect(
        runWiki(config, ["doctor", "--agent", "Marketing中文"], rosterConfig, true),
      ).rejects.toThrow(
        'Invalid --agent id "Marketing中文". Use `openclaw agents list` to see configured agents.',
      );
    });

    it("refuses a rewritten --agent for shared-memory search and get", async () => {
      const { config } = await createCliVault({ config: { vault: { scope: "global" } } });
      const agent = ["--agent", "Marketing中文", "--backend", "shared"];
      for (const args of [
        ["search", "hello", ...agent, "--corpus", "memory"],
        ["get", "notes", ...agent, "--corpus", "all"],
      ]) {
        await expect(runWiki(config, args, appConfig, true)).rejects.toThrow(
          'Invalid --agent id "Marketing中文".',
        );
      }
      const owner = await createCliVault({
        config: { vault: { scope: "global" }, bridge: { ownership: "owner" } },
      });
      const args = ["search", "hello", ...agent.slice(0, 2), "--backend", "local"];
      await expect(
        runWiki(owner.config, [...args, "--corpus", "memory"], appConfig, true),
      ).resolves.toContain("No wiki or memory results.");
    });

    it("keeps --agent inert for global vault initialization", async () => {
      const { rootDir, config } = await createCliVault({ config: { vault: { scope: "global" } } });
      await runWiki(config, ["init", "--agent", "Support Team"], appConfig, true);
      await expect(fs.stat(path.join(rootDir, "index.md"))).resolves.toBeDefined();
    });

    it("does not require an agent to probe Obsidian CLI availability", async () => {
      const { config } = await createCliVault({ config: { vault: { scope: "agent" } } });
      const program = createProgram(config, { agents: { entries: {} } }, true);
      const obsidian = program.commands[0]!.commands.find(
        (command) => command.name() === "obsidian",
      )!;
      const action = vi.fn();
      obsidian.commands.find((command) => command.name() === "status")!.action(action);
      await expect(
        program.parseAsync(["wiki", "obsidian", "status"], { from: "user" }),
      ).resolves.toBeDefined();
      expect(action).toHaveBeenCalledOnce();
    });
  });
});
