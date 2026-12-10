import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetAntigravityToolsSession, prepareAntigravityToolsTurn } from "./antigravity-tools.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function setup(version = "1.5.26", name = "agy") {
  const root = mkdtempSync(path.join(tmpdir(), "agy-tools-"));
  roots.push(root);
  const agy = path.join(root, name);
  fs.writeFileSync(agy, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  const openToolLoopback = vi.fn(async (options?: { bearer?: string }) => ({
    url: "http://127.0.0.1:4321/mcp",
    headers: { Authorization: `Bearer ${options?.bearer ?? "b".repeat(64)}` },
    bearer: options?.bearer ?? "b".repeat(64),
    toolNames: ["message"],
    catalogFingerprint: "catalog-1",
    close: async () => ({ didSendViaMessagingTool: false }),
  }));
  const resourceKey = `agent:main:harness:acp-antigravity:${path.basename(root)}`;
  const turn = (enabled = true) =>
    prepareAntigravityToolsTurn({
      hostCapabilities: { openToolLoopback } as never,
      enabled,
      includeShell: true,
      resourceKey,
      command: [agy, "acp"],
      assertActive: () => {},
    });
  return { agy, resourceKey, openToolLoopback, turn };
}

// The fixture agy is a POSIX shell script, which Windows cannot execute without a shell.
describe.skipIf(process.platform === "win32")("prepareAntigravityToolsTurn", () => {
  it("serves the turn's loopback as the session's HTTP tool server", async () => {
    const { resourceKey, openToolLoopback, turn } = setup();
    const first = await turn();
    expect(first.mcpServers).toEqual([
      {
        type: "http",
        name: "openclaw",
        url: "http://127.0.0.1:4321/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${"b".repeat(64)}` }],
      },
    ]);
    expect(first.reconnect).toBe(true);
    expect(openToolLoopback).toHaveBeenLastCalledWith(
      expect.objectContaining({ bearer: undefined, hostOwnedTools: ["exec", "process"] }),
    );
    // The next turn keeps the session's bearer and catalog, so the session is reused.
    expect((await turn()).reconnect).toBe(false);
    expect(openToolLoopback).toHaveBeenLastCalledWith(
      expect.objectContaining({ bearer: "b".repeat(64) }),
    );
    forgetAntigravityToolsSession(resourceKey);
  });

  it("checks the agy version without the Gateway's own environment", async () => {
    const { agy, resourceKey, openToolLoopback } = setup();
    // Reports an old version when it can see a Gateway-only variable.
    fs.writeFileSync(agy, `#!/bin/sh\n[ -n "$OCX_GATEWAY_ONLY" ] && echo 1.5.1 || echo 1.5.26\n`);
    vi.stubEnv("OCX_GATEWAY_ONLY", "1");
    try {
      await prepareAntigravityToolsTurn({
        hostCapabilities: { openToolLoopback } as never,
        enabled: true,
        includeShell: false,
        resourceKey,
        command: [agy, "acp"],
        assertActive: () => {},
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(openToolLoopback).toHaveBeenCalled();
  });

  it("revokes the grant when the turn ends during the open", async () => {
    const { agy, resourceKey, openToolLoopback } = setup();
    const close = vi.fn(async () => ({ didSendViaMessagingTool: false }));
    let live = true;
    openToolLoopback.mockImplementationOnce(async () => {
      live = false;
      return {
        url: "http://127.0.0.1:4321/mcp",
        headers: { Authorization: `Bearer ${"c".repeat(64)}` },
        bearer: "c".repeat(64),
        toolNames: [],
        catalogFingerprint: "catalog-1",
        close,
      };
    });
    const turn = prepareAntigravityToolsTurn({
      hostCapabilities: { openToolLoopback } as never,
      enabled: true,
      includeShell: false,
      resourceKey,
      command: [agy, "acp"],
      assertActive: () => {
        if (!live) {
          throw new Error("turn ended");
        }
      },
    });
    await expect(turn).rejects.toThrow("turn ended");
    expect(close).toHaveBeenCalledOnce();
  });

  it("refuses an agy too old for HTTP tool servers", async () => {
    const { openToolLoopback, turn } = setup("1.5.25");
    await expect(turn()).rejects.toThrow("reports 1.5.25");
    expect(openToolLoopback).not.toHaveBeenCalled();
  });

  it("refuses a launch whose version is not agy's", async () => {
    // A wrapper such as `node agy.js` answers with Node's version.
    const { openToolLoopback, turn } = setup("v26.14.0");
    await expect(turn()).rejects.toThrow("did not report an agy version");
    expect(openToolLoopback).not.toHaveBeenCalled();
  });

  it("probes the agy that ACP launches from the turn's directory", async () => {
    const { agy, openToolLoopback } = setup();
    const resourceKey = `agent:main:harness:acp-antigravity:cwd-${path.basename(path.dirname(agy))}`;
    const toolsTurn = await prepareAntigravityToolsTurn({
      hostCapabilities: { openToolLoopback } as never,
      enabled: true,
      includeShell: false,
      resourceKey,
      command: ["./agy", "acp"],
      cwd: path.dirname(agy),
      assertActive: () => {},
    });
    expect(toolsTurn.mcpServers).toHaveLength(1);
    forgetAntigravityToolsSession(resourceKey);
  });

  it("refuses a .cmd shim, which can't run without a shell", async () => {
    const { turn } = setup("1.6.0", "agy.cmd");
    await expect(turn()).rejects.toThrow("agy.exe on Windows");
  });

  it("refuses a wrapper launch, whose version can't vouch for agy", async () => {
    // `pnpm --version` prints a bare version of its own.
    const { openToolLoopback, turn } = setup("10.2.0", "pnpm");
    await expect(turn()).rejects.toThrow("need a direct agy launch");
    expect(openToolLoopback).not.toHaveBeenCalled();
  });

  it("restarts agy without tools after an unclean tools turn", async () => {
    const { resourceKey, openToolLoopback, turn } = setup();
    await (await turn()).close(false);
    openToolLoopback.mockResolvedValueOnce(undefined as never);
    const denied = await turn();
    expect(denied).toMatchObject({ reconnect: true, mcpServers: [] });
    openToolLoopback.mockResolvedValueOnce(undefined as never);
    expect((await turn()).reconnect).toBe(false);
    forgetAntigravityToolsSession(resourceKey);
  });

  it("restarts agy without tools on a first turn core serves none", async () => {
    const { resourceKey, openToolLoopback, turn } = setup();
    openToolLoopback.mockResolvedValueOnce(undefined as never);
    expect((await turn()).reconnect).toBe(true);
    forgetAntigravityToolsSession(resourceKey);
  });

  it("checks a refused agy again, so updating it works without a Gateway restart", async () => {
    const { agy, resourceKey, turn } = setup("1.5.25");
    await expect(turn()).rejects.toThrow("need agy 1.5.26");
    fs.writeFileSync(agy, "#!/bin/sh\necho 1.6.0\n", { mode: 0o755 });
    expect((await turn()).mcpServers).toHaveLength(1);
    forgetAntigravityToolsSession(resourceKey);
  });

  it("restarts the session on a fresh bearer after an unclean turn", async () => {
    const { resourceKey, openToolLoopback, turn } = setup();
    await (await turn()).close(false);
    const next = await turn();
    expect(next.reconnect).toBe(true);
    expect(openToolLoopback).toHaveBeenLastCalledWith(
      expect.objectContaining({ bearer: undefined }),
    );
    forgetAntigravityToolsSession(resourceKey);
  });

  it("restarts the session when core serves a fresh bearer", async () => {
    const { resourceKey, openToolLoopback, turn } = setup();
    await turn();
    openToolLoopback.mockImplementationOnce(async () => ({
      ...(await openToolLoopback.getMockImplementation()!()),
      bearer: "c".repeat(64),
    }));
    expect((await turn()).reconnect).toBe(true);
    forgetAntigravityToolsSession(resourceKey);
  });

  it("restarts a session that had tools once the bridge is turned off", async () => {
    const { openToolLoopback, turn } = setup();
    await turn();
    const off = await turn(false);
    expect(off.reconnect).toBe(true);
    expect(off.mcpServers).toEqual([]);
    expect(openToolLoopback).toHaveBeenCalledTimes(1);
    await off.close(true);
    expect((await turn(false)).reconnect).toBe(false);
  });

  it("still restarts after an interrupted bridge-off turn", async () => {
    const { turn } = setup();
    await turn();
    const interrupted = await turn(false);
    await interrupted.drain();
    await interrupted.close(false);
    const retry = await turn(false);
    expect(retry.reconnect).toBe(true);
    await retry.close(true);
    expect((await turn(false)).reconnect).toBe(false);
  });
});
