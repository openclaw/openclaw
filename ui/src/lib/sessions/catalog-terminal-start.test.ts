import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalGatewayClient } from "../../components/terminal/terminal-connection.ts";
import { prepareCatalogTerminal, takePreparedCatalogTerminal } from "./catalog-terminal-start.ts";
import { startClaudeCodeLoginTerminal } from "./catalog-terminal.ts";

const params = { catalogId: "codex", agentId: "main", hostId: "gateway:local", cwd: "/w" };

function createClient(sessionId: string, onRequest?: (method: string) => unknown) {
  const opened = { sessionId, agentId: "main", shell: "sh", cwd: "/w", confined: false };
  let listener: Parameters<TerminalGatewayClient["addEventListener"]>[0] | undefined;
  const request = vi.fn(async (method: string, _params?: unknown) => {
    const response = onRequest?.(method);
    if (response !== undefined) {
      return response;
    }
    if (method === "terminal.open" || method === "sessions.catalog.startTerminal") {
      listener?.({ event: "terminal.data", payload: { sessionId, seq: 5, data: "ready" } });
      return opened;
    }
    return method === "terminal.attach" ? { ...opened, seq: 5, buffer: "ready" } : { ok: true };
  });
  const client: TerminalGatewayClient = {
    request: request as TerminalGatewayClient["request"],
    addEventListener(handler) {
      listener = handler;
      return () => {
        listener = undefined;
      };
    },
    forceReconnect: () => undefined,
  };
  return { client, request };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("startClaudeCodeLoginTerminal", () => {
  it("hands off buffered output only after the fresh shell accepts one fixed command", async () => {
    const ack = Promise.withResolvers<{ ok: boolean }>();
    const input = Promise.withResolvers<void>();
    const { client, request } = createClient("fresh-pty", (method) => {
      if (method === "terminal.input") {
        input.resolve();
        return ack.promise;
      }
      return undefined;
    });
    const launch = startClaudeCodeLoginTerminal(client, "main", () => true);
    await input.promise;
    expect(takePreparedCatalogTerminal("fresh-pty", client)).toBeNull();
    ack.resolve({ ok: true });
    const { sessionId } = await launch;
    const terminal = takePreparedCatalogTerminal(sessionId, client)!;
    const sink = { onData: vi.fn(), onExit: vi.fn(), onReplay: vi.fn() };
    terminal.bind(sink);
    expect(sink.onData).toHaveBeenCalledExactlyOnceWith("ready");
    expect(takePreparedCatalogTerminal(sessionId, client)).toBeNull();
    terminal.connection.suspend();
    expect((await terminal.connection.resume()).size).toBe(0);
    expect(request.mock.calls.map(([method, args]) => [method, args])).toEqual([
      ["terminal.open", { agentId: "main", cols: 80, rows: 24 }],
      ["terminal.input", { sessionId: "fresh-pty", data: "claude auth login\r" }],
      ["terminal.attach", { sessionId: "fresh-pty" }],
    ]);
    terminal.connection.dispose();
  });

  it.each(["cancel-open", "cancel-input", "refused", "no-ack"] as const)(
    "closes the new terminal without handing off or retrying: %s",
    async (outcome) => {
      let current = true;
      const { client, request } = createClient("fresh-pty", (method) => {
        if (method === "terminal.open" && outcome === "cancel-open") {
          current = false;
        }
        if (method === "terminal.input") {
          if (outcome === "cancel-input") {
            current = false;
          } else if (outcome === "refused") {
            return { ok: false };
          } else if (outcome === "no-ack") {
            throw new Error("connection lost");
          }
        }
        return undefined;
      });
      await expect(startClaudeCodeLoginTerminal(client, "main", () => current)).rejects.toThrow();
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "terminal.open",
        ...(outcome === "cancel-open" ? [] : ["terminal.input"]),
        "terminal.close",
      ]);
      expect(request).toHaveBeenCalledWith("terminal.close", { sessionId: "fresh-pty" });
      expect(takePreparedCatalogTerminal("fresh-pty", client)).toBeNull();
    },
  );
});

describe("prepareCatalogTerminal", () => {
  it("closes an unclaimed PTY when its handoff expires", async () => {
    vi.useFakeTimers();
    const { client, request } = createClient("pty-expired");
    await prepareCatalogTerminal(client, params, () => true);
    expect(request).not.toHaveBeenCalledWith("terminal.close", expect.anything());

    await vi.advanceTimersByTimeAsync(60_000);

    expect(request).toHaveBeenCalledWith("terminal.close", { sessionId: "pty-expired" });
    expect(takePreparedCatalogTerminal("pty-expired", client)).toBeNull();
  });

  it("hands a claimed PTY to its page without closing it", async () => {
    vi.useFakeTimers();
    const { client, request } = createClient("pty-claimed");
    await prepareCatalogTerminal(client, params, () => true);

    expect(takePreparedCatalogTerminal("pty-claimed", client)?.result.sessionId).toBe(
      "pty-claimed",
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).not.toHaveBeenCalledWith("terminal.close", expect.anything());
  });
});
