import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { AsyncWorkScope } from "openclaw/plugin-sdk/concurrency-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerCodexSessionCli } from "./session-cli.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-runtime")>()),
  callGatewayFromCli,
}));

const catalog = {
  hosts: [
    {
      hostId: "gateway:local\u001b",
      label: "Mac\u001b[31mBook Pro",
      kind: "gateway",
      connected: true,
      sessions: [
        {
          threadId: "00000000-0000-4000-8000-000000000002\u001b[2J",
          name: "Build Codex fleet sessions\u0007\n",
          cwd: "/Users/test/Projects/openclaw\u001b]0;owned\u0007",
          status: "idle\u001b",
          recencyAt: 1_788_805_800,
          source: "vscode",
          modelProvider: "openai",
          gitBranch: "codex/codex-session-fleet\u0000",
        },
      ],
      nextCursor: "gateway-next\u001b[2J",
    },
    {
      hostId: "node:devbox",
      label: "Dev Box",
      kind: "node",
      connected: false,
      nodeId: "devbox",
      sessions: [],
      error: { code: "NODE_OFFLINE\u001b", message: "Paired node is offline\nretry\u0007" },
    },
  ],
};

function gatewayCatalog(hosts: unknown[]) {
  return { catalogs: [{ id: "codex", hosts }] };
}

async function runCli(
  args: string[],
  flags: Record<string, string | boolean> = {},
): Promise<string> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk): boolean => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    const program = new Command().exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerCodexSessionCli(program);
    const options = Object.entries(flags).flatMap(([name, value]) =>
      value === true ? [`--${name}`] : [`--${name}`, String(value)],
    );
    await program.parseAsync(["codex", ...args, ...options], { from: "user" });
    return chunks.join("");
  } finally {
    write.mockRestore();
  }
}

function expectGateway(
  action: string,
  params: Record<string, unknown>,
  options: Record<string, string | boolean> = { timeout: "75000", json: false },
) {
  expect(callGatewayFromCli).toHaveBeenCalledWith(
    `sessions.catalog.${action}`,
    options,
    { catalogId: "codex", ...params },
    { mode: "cli", scopes: ["operator.write"] },
  );
}

describe("registerCodexSessionCli", () => {
  beforeEach(() => {
    callGatewayFromCli.mockReset().mockResolvedValue(gatewayCatalog(catalog.hosts));
  });

  describe("plugin-plan", () => {
    const release = { version: "2.0.0", sha256: "a".repeat(64) };
    const old = { version: "1.0.0", sha256: "b".repeat(64) };
    const pilot = { host: "dev-1", account: "alice", offered: release, installed: old };
    const inventory = {
      plugin: "review@internal",
      agent: "deploy",
      release,
      targets: [
        pilot,
        { ...pilot, account: "bob", installed: release },
        { ...pilot, host: "dev-2", offered: { ...release, sha256: old.sha256 } },
        { host: "dev-3", account: "alice", offline: true },
        { ...pilot, host: "dev-4", installed: null },
      ],
    };

    async function plan(data: unknown, expected?: string) {
      const dir = await mkdtemp(join(tmpdir(), "codex-plan-"));
      try {
        const path = join(dir, "inventory.json");
        await writeFile(path, typeof data === "string" ? data : JSON.stringify(data));
        return await runCli(["plugin-plan", path], expected ? { "expect-plan": expected } : {});
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    it("separates offline and mismatched sources from update candidates without contacting hosts", async () => {
      const result = JSON.parse(await plan(inventory));
      expect(result.targets.map((target: { action: string }) => target.action)).toEqual([
        "update",
        "current",
        "source-mismatch",
        "offline",
        "install",
      ]);
      expect(result.planSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(
        await plan({ ...inventory, targets: inventory.targets.toReversed() }, result.planSha256),
      ).toEqual(JSON.stringify(result, null, 2) + "\n");
      for (const changed of [
        { agent: "other" },
        { plugin: "review@other" },
        { release: old },
        { targets: [pilot] },
        { targets: [{ ...pilot, offered: old }, ...inventory.targets.slice(1)] },
      ]) {
        await expect(plan({ ...inventory, ...changed }, result.planSha256)).rejects.toThrow(
          /plan changed/i,
        );
      }
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    });

    it("locates bad fields without printing inventory values", async () => {
      await expect(plan("{secret")).rejects.toThrow(/^Invalid JSON in Codex plugin inventory\.$/);
      await expect(
        plan({
          ...inventory,
          targets: [pilot, { ...pilot, account: "private", installed: undefined }],
        }),
      ).rejects.toThrow("Invalid Codex plugin inventory at targets.1.installed.");
      await expect(plan(inventory, "short")).rejects.toThrow(/64-character/);
    });

    it("rejects ambiguous targets and incomplete inventory", async () => {
      for (const targets of [
        [],
        [pilot, pilot],
        [{ ...pilot, installed: undefined }],
        [{ ...pilot, offline: true }],
        [{ ...pilot, offered: { ...release, sha256: "short" } }],
      ]) {
        await expect(plan({ ...inventory, targets })).rejects.toThrow(/inventory/i);
      }
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    });
  });

  describe("sessions", () => {
    it("maps non-archived filters and a host cursor to the catalog Gateway method", async () => {
      const output = await runCli(["sessions"], {
        agent: "JarVis",
        search: "  openclaw  ",
        host: "node:devbox",
        limit: "25",
        cursor: "node-next",
        url: "ws://gateway.test",
        token: "secret",
        timeout: "1234",
        json: true,
      });
      expectGateway(
        "list",
        {
          agentId: "jarvis",
          search: "openclaw",
          limitPerHost: 25,
          hostIds: ["node:devbox"],
          cursors: { "node:devbox": "node-next" },
        },
        { url: "ws://gateway.test", token: "secret", timeout: "1234", json: true },
      );
      expect(JSON.parse(output)).toEqual({ hosts: [catalog.hosts[1]] });
    });

    it("renders metadata, pagination and offline errors without terminal controls", async () => {
      const output = await runCli(["sessions"]);
      expectGateway("list", {});
      expect(output).toContain("MacBook Pro (gateway · gateway:local) — connected — 1 session");
      expect(output).toContain("00000000-0000-4000-8000-000000000002");
      expect(output).toContain("Build Codex fleet sessions\\n");
      expect(output).toContain("/Users/test/Projects/openclaw");
      expect(output).toContain("branch codex/codex-session-fleet");
      expect(output).toContain("source vscode · provider openai");
      expect(output).toContain(
        "repeat the same filters with --host 'gateway:local' --cursor 'gateway-next'",
      );
      expect(output).toContain("Dev Box (node · node:devbox · devbox) — offline — 0 sessions");
      expect(output).toContain("Error [NODE_OFFLINE]: Paired node is offline\\nretry");
      for (const control of ["\u001b", "\u0007", "\u0000"]) {
        expect(output).not.toContain(control);
      }
    });

    it("reports empty catalog and unmatched host results", async () => {
      callGatewayFromCli.mockResolvedValue(gatewayCatalog([]));
      expect(await runCli(["sessions"])).toBe("No Codex session hosts found.\n");
      expect(await runCli(["sessions"], { host: "node:missing" })).toBe(
        'No Codex session host matched "node:missing".\n',
      );
    });

    it("prints no session list that lands after Ctrl+C", async () => {
      const work = new AsyncWorkScope();
      callGatewayFromCli.mockImplementation(async () => {
        work.beginClose();
        return gatewayCatalog(catalog.hosts);
      });
      expect(await work.run(() => runCli(["sessions"], { json: true }))).toBe("");
    });
  });

  describe("continue", () => {
    it.each([false, true])("continues a Gateway-local thread (JSON=%s)", async (json) => {
      const sessionKey = "harness:codex:supervision:branch\u001b[2J";
      callGatewayFromCli.mockResolvedValueOnce({ sessionKey, ignored: true });
      const output = await runCli(["continue", "thread-1"], {
        agent: "JarVis",
        host: "gateway:local:source-a",
        ...(json ? { json: true } : {}),
      });
      expectGateway(
        "continue",
        {
          agentId: "jarvis",
          hostId: "gateway:local:source-a",
          threadId: "thread-1",
        },
        { timeout: "30000", json },
      );
      if (json) {
        expect(JSON.parse(output)).toEqual({ sessionKey });
      } else {
        expect(output).toBe("OpenClaw session: harness:codex:supervision:branch\n");
      }
    });
  });

  describe("archive", () => {
    it("renders a successful archive in human-readable output", async () => {
      callGatewayFromCli.mockResolvedValueOnce({ ok: true });
      const output = await runCli(["archive", "thread-2"], { "confirm-no-other-runner": true });
      expect(output).toBe("Archived Codex thread thread-2.\n");
    });
  });

  it.each([
    [["sessions", "--archived"], "unknown option '--archived'"],
    [["sessions", "--cursor", "next"], "--cursor requires --host"],
    [["sessions", "--limit", "1.5"], "--limit must be an integer between 1 and 100"],
    [["sessions", "--limit", "101"], "--limit must be an integer between 1 and 100"],
    [["continue", "   "], "Codex thread id must not be empty"],
    [["archive", "thread-1"], "--confirm-no-other-runner is required"],
  ] satisfies [string[], string][])("rejects %j before Gateway access", async (args, message) => {
    await expect(runCli(args)).rejects.toThrow(message);
    expect(callGatewayFromCli).not.toHaveBeenCalled();
  });

  it.each([
    {
      args: ["sessions"],
      result: { catalogs: null },
      message: "Codex session catalog returned an invalid result",
    },
    { args: ["sessions"], result: { catalogs: [] }, message: "catalog is unavailable" },
    { args: ["continue", "thread-1"], result: { sessionKey: " " }, message: "invalid session key" },
    {
      args: ["archive", "thread-1", "--confirm-no-other-runner"],
      result: { ok: false },
      message: "Codex session archive returned an invalid result",
    },
  ])("rejects malformed Gateway response: $message", async ({ args, result, message }) => {
    callGatewayFromCli.mockResolvedValueOnce(result);
    await expect(runCli(args)).rejects.toThrow(message);
  });
});
