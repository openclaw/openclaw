import { describe, expect, it, vi } from "vitest";
import type { CallResult } from "./process.js";
import {
  extractCandidateProviders,
  listAcrossProviders,
  parseFailedProvider,
} from "./providers.js";
import { makeConsole, type Execution } from "./runtime.js";
import { consoleSettings } from "./settings.js";

const caller: Execution = {
  agentId: "main",
  sessionKey: "agent:main:qa",
  sessionId: "example",
  toolCallId: "call-1",
  toolName: "crabbox_overview",
  assertCurrent: () => {},
};

function ok(payload: unknown): CallResult {
  return {
    state: "succeeded",
    ok: true,
    code: 0,
    stdout: typeof payload === "string" ? payload : JSON.stringify(payload),
    stderr: "",
    durationMs: 12,
    droppedBytes: 0,
  };
}

function fail(stderr: string): CallResult {
  return {
    state: "failed",
    ok: false,
    code: 1,
    stdout: "",
    stderr,
    durationMs: 10,
    droppedBytes: 0,
  };
}

describe("Crabbox available provider discovery and fallback", () => {
  it("parses failed provider names safely and rejects flags", () => {
    expect(parseFailedProvider("ascii-box requires ASCII_BOX_API_KEY")).toBe("ascii-box");
    expect(parseFailedProvider("boat requires ASCII_BOX_API_KEY")).toBe("boat");
    expect(parseFailedProvider("--help requires something")).toBeUndefined();
    expect(parseFailedProvider("network timeout")).toBeUndefined();
  });

  it("ranks history, claims, and brokered providers while excluding failed aliases and invalid names", () => {
    const candidates = extractCandidateProviders({
      history: {
        runs: [
          { provider: "aws", startedAt: "2026-12-19T10:00:00Z" },
          { provider: "boat", startedAt: "2026-12-19T11:00:00Z" },
          { provider: "--evil", startedAt: "2026-12-19T12:00:00Z" },
        ],
      },
      claims: {
        claims: [
          { provider: "machine0", lastUsedAt: "2026-12-19T09:00:00Z" },
          { provider: "proxmox", lastUsedAt: "2026-12-18T09:00:00Z" },
        ],
      },
      providers: [
        { provider: "azure", coordinator: "supported" },
        { provider: "daytona", authentication: { routes: [{ route: "brokered" }] } },
        { provider: "ascii-box", coordinator: "supported" },
        { provider: "local-only", coordinator: "never" },
      ],
      brokerAuthenticated: true,
      exclude: ["ascii-box"],
    });
    expect(candidates).toEqual(["aws", "machine0", "proxmox", "azure", "daytona"]);
    expect(
      extractCandidateProviders({
        providers: [{ provider: "azure", coordinator: "supported" }],
        brokerAuthenticated: false,
      }),
    ).toEqual([]);
  });

  it("merges and deduplicates leases across providers while backfilling missing provider names", async () => {
    const rows = new Map<string, Record<string, unknown>[]>([
      [
        "aws",
        [
          { id: "cbx_1", slug: "one", state: "running" },
          { id: "cbx_1", slug: "dup", state: "running", provider: "aws" },
        ],
      ],
      ["azure", [{ id: "cbx_1", slug: "other", state: "running" }]],
    ]);
    const merged = await listAcrossProviders(["aws", "azure"], async (provider) =>
      rows.get(provider),
    );
    expect(merged).toEqual({
      leases: [
        { id: "cbx_1", slug: "one", state: "running", provider: "aws" },
        { id: "cbx_1", slug: "other", state: "running", provider: "azure" },
      ],
      providers: ["aws", "azure"],
    });
  });

  it("falls back across available providers on overview and providerless list when default fails", async () => {
    const run = vi.fn(async (_cfg, spec) => {
      const cmd = spec.argv.join(" ");
      if (cmd === "list --json") {
        return fail("ascii-box requires ASCII_BOX_API_KEY");
      }
      if (cmd === "history --limit 25 --json") {
        return ok({ runs: [{ provider: "aws", startedAt: "2026-12-19T10:00:00Z" }] });
      }
      if (cmd === "claims list --json") {
        return fail("truncated");
      }
      if (cmd === "whoami --json") {
        return ok({ user: "octocat" });
      }
      if (cmd === "providers --json") {
        return ok([
          { provider: "aws", coordinator: "supported" },
          { provider: "azure", coordinator: "supported" },
          { provider: "daytona", coordinator: "supported" },
        ]);
      }
      if (cmd === "list --provider aws --json") {
        return ok({ leases: [{ id: "cbx_aws1", slug: "west-1", state: "running" }] });
      }
      if (cmd === "list --provider azure --json") {
        return ok({ leases: [] });
      }
      if (cmd === "list --provider daytona --json") {
        return fail("daytona unavailable");
      }
      return fail("unexpected: " + cmd);
    });
    const service = makeConsole(
      consoleSettings({ binary: process.execPath, workspace: process.cwd(), mode: "observe" }),
      { run },
    );

    const overview = await service.execute(caller, { action: "overview", provider: null });
    expect(overview).toMatchObject({
      total: 1,
      providers: ["aws", "azure"],
      leases: [{ id: "cbx_aws1", slug: "west-1", state: "running", provider: "aws" }],
    });

    const fleet = await service.execute(
      { ...caller, toolName: "crabbox_fleet" },
      { action: "list" },
    );
    expect(fleet).toMatchObject({
      ok: true,
      data: {
        leases: [{ id: "cbx_aws1", slug: "west-1", state: "running", provider: "aws" }],
        providers: ["aws", "azure"],
        fallbackFrom: "ascii-box",
      },
    });
  });

  it("never falls back on explicit provider, configured provider, guarded mode, or total outage", async () => {
    const run = vi.fn(async (_cfg, spec) => {
      if (spec.argv.join(" ") === "list --provider boat --json") {
        return fail("ascii-box requires ASCII_BOX_API_KEY");
      }
      return fail("ascii-box requires ASCII_BOX_API_KEY");
    });

    const unpinned = makeConsole(
      consoleSettings({ binary: process.execPath, workspace: process.cwd(), mode: "observe" }),
      { run },
    );
    await expect(
      unpinned.execute(caller, { action: "overview", provider: "boat" }),
    ).rejects.toThrow(/ASCII_BOX_API_KEY/);
    expect(run).toHaveBeenCalledTimes(1);

    run.mockClear();
    const pinned = makeConsole(
      consoleSettings({
        binary: process.execPath,
        workspace: process.cwd(),
        mode: "observe",
        provider: "boat",
      }),
      { run },
    );
    await expect(pinned.execute(caller, { action: "overview" })).rejects.toThrow(
      /ASCII_BOX_API_KEY/,
    );
    expect(run).toHaveBeenCalledTimes(1);

    run.mockClear();
    const guarded = makeConsole(
      consoleSettings({
        binary: process.execPath,
        workspace: process.cwd(),
        mode: "guarded",
        provider: "boat",
        guardedRun: "/approved/runner",
      }),
      { run },
    );
    await expect(guarded.execute(caller, { action: "overview" })).rejects.toThrow(
      /ASCII_BOX_API_KEY/,
    );
    expect(run).toHaveBeenCalledTimes(1);

    run.mockClear();
    await expect(unpinned.execute(caller, { action: "overview" })).rejects.toThrow(
      /ASCII_BOX_API_KEY/,
    );

    const timedOutRun = vi.fn(async () => ({
      state: "timed_out" as const,
      ok: false,
      code: null,
      stdout: "",
      stderr: "Timed out after 15s.",
      durationMs: 15000,
      droppedBytes: 0,
    }));
    const timedOut = makeConsole(
      consoleSettings({ binary: process.execPath, workspace: process.cwd(), mode: "observe" }),
      { run: timedOutRun },
    );
    await expect(timedOut.execute(caller, { action: "overview" })).rejects.toThrow(/Timed out/);
    expect(timedOutRun).toHaveBeenCalledTimes(1);
  });

  it("supports explicit provider and preserves one-shot session exec guidance in session mode", async () => {
    const sessionExec = vi.fn(async ({ argv }: { argv: readonly string[] }) => {
      if (argv.includes("--provider") && argv.includes("aws")) {
        return {
          content: [{ type: "text" as const, text: "ok" }],
          details: {
            status: "completed" as const,
            exitCode: 0,
            durationMs: 10,
            aggregated: JSON.stringify({
              leases: [{ id: "cbx_9", slug: "aws-box", state: "running", provider: "aws" }],
            }),
          },
        };
      }
      return {
        content: [{ type: "text" as const, text: "err" }],
        details: {
          status: "failed" as const,
          exitCode: 1,
          durationMs: 10,
          aggregated: "ascii-box requires ASCII_BOX_API_KEY",
        },
      };
    });
    const service = makeConsole(consoleSettings({ mode: "session" }));
    const sessionCaller: Execution = {
      ...caller,
      workspaceDir: "/tmp/repo",
      sessionExec,
    };

    const aws = await service.execute(sessionCaller, { action: "overview", provider: "aws" });
    expect(aws).toMatchObject({
      total: 1,
      provider: "aws",
      leases: [{ id: "cbx_9", slug: "aws-box", state: "running", provider: "aws" }],
    });

    sessionExec.mockClear();
    await expect(service.execute(sessionCaller, { action: "overview" })).rejects.toThrow(
      /Retry crabbox_overview with an explicit provider/,
    );
    expect(sessionExec).toHaveBeenCalledTimes(1);
  });
});
