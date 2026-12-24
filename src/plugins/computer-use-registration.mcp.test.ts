import { ReadBuffer, type JSONRPCMessage } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createMcpStdioClient } from "../agents/mcp-stdio-client.js";
import {
  createStdioProcessFixture,
  waitForStdioCleanup,
  writeRpc,
} from "../agents/mcp-stdio.test-support.js";
import {
  registerComputerUseProvider,
  type ComputerUseProvider,
} from "./computer-use-registration.js";
import type { OpenClawPluginNodeHostCommand } from "./types.node-host.js";

const spawn = vi.hoisted(() => vi.fn());
const closeProcess = vi.hoisted(() => vi.fn());
vi.mock("../process/owned-stdio.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/owned-stdio.js")>();
  return {
    ...actual,
    createOwnedStdioProcess: spawn,
    closeOwnedStdioProcess: closeProcess,
  };
});

const frame = {
  format: "png",
  base64: "cGl4ZWxz",
  width: 2,
  height: 2,
  displayFrameId: "frame-1",
};
const ownerId = "123e4567-e89b-42d3-a456-426614174000";
type Execution = Awaited<ReturnType<ComputerUseProvider["openExecution"]>>;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  spawn.mockReset();
  closeProcess.mockReset();
});

function fixture() {
  const process = createStdioProcessFixture();
  spawn.mockImplementation(process.spawn);
  closeProcess.mockImplementation(
    async (child: ReturnType<typeof createStdioProcessFixture>["child"]) => {
      child.kill("SIGTERM");
      await waitForStdioCleanup(child);
    },
  );
  process.child.kill.mockImplementation((signal) => {
    process.root.resolve({ code: null, signal: signal ?? null });
    process.extinction.resolve();
  });
  const messages: JSONRPCMessage[] = [];
  const buffer = new ReadBuffer();
  let held: ReturnType<typeof createDeferred<string | number>> | undefined;
  process.stdin.on("data", (chunk: Buffer) => {
    buffer.append(chunk);
    let message: JSONRPCMessage | null;
    while ((message = buffer.readMessage()) !== null) {
      messages.push(message);
      if (!("id" in message) || !("method" in message)) {
        continue;
      }
      if (message.method === "initialize") {
        writeRpc(process.stdout, {
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-06-18" },
        });
      } else if (message.method === "tools/call") {
        if (held) {
          held.resolve(message.id);
          held = undefined;
        } else {
          writeRpc(process.stdout, {
            jsonrpc: "2.0",
            id: message.id,
            result: message.params?.name === "snapshot" ? frame : { ok: true },
          });
        }
      }
    }
  });
  const client = createMcpStdioClient({
    command: "fixture-shared-computer",
    env: {},
    clientInfo: { name: "shared-computer-test", version: "1" },
    protocolVersion: "2025-06-18",
    startupTimeoutMs: 1000,
    maxPendingRequests: 4,
    maxFrameBytes: 4096,
    errors: {
      unavailable: (message, cause) => new Error(`unavailable: ${message}`, { cause }),
      protocol: (message, cause) => new Error(`protocol: ${message}`, { cause }),
    },
  });
  cleanups.push(async () => {
    process.cleanup();
    await client.stop();
  });
  const snapshot = vi.fn<Execution["snapshot"]>(async (params, signal, assertCurrent) =>
    JSON.stringify(
      await client.request(
        "tools/call",
        { name: "snapshot", arguments: { params } },
        {
          timeoutMs: 1000,
          signal,
          assertCurrent,
        },
      ),
    ),
  );
  const act = vi.fn<Execution["act"]>(async (params, signal, assertCurrent) =>
    JSON.stringify(
      await client.request(
        "tools/call",
        { name: "act", arguments: { params } },
        {
          timeoutMs: 1000,
          signal,
          assertCurrent,
        },
      ),
    ),
  );
  const close = vi.fn<Execution["close"]>(async () => await client.stop());
  const openExecution = vi.fn(async () => ({ snapshot, act, close }));
  const commands: OpenClawPluginNodeHostCommand[] = [];
  registerComputerUseProvider(
    { registerNodeHostCommand: (command) => commands.push(command) },
    {
      id: "fixture",
      label: "Fixture",
      supportsRevocableDesktop: true,
      capabilities: () => ({
        contractVersion: 2,
        provider: { id: "fixture", label: "Fixture", generation: "generation-1" },
        actions: ["screenshot", "key"],
        targets: ["screen"],
        deliveryModes: ["foreground"],
        observations: ["image"],
        features: { recording: false, agentCursor: false, multiDisplay: false },
      }),
      isAvailable: () => client.isAvailable(),
      openExecution,
    },
  );
  return {
    client,
    process,
    snapshot: commands[0]!,
    computer: commands[1]!,
    openExecution,
    close,
    holdNext: () => {
      held = createDeferred<string | number>();
      return held.promise;
    },
    reply: (id: string | number, result: unknown) =>
      writeRpc(process.stdout, { jsonrpc: "2.0", id, result }),
    requests: () =>
      messages.filter((message) => "method" in message && message.method === "tools/call"),
  };
}

it.each([
  { operation: "snapshot", agent: true },
  { operation: "snapshot", agent: false },
  { operation: "input", agent: true },
  { operation: "command snapshot", agent: true },
] as const)(
  "retiring a $operation consumer preserves its shared MCP owner (agent=$agent)",
  async ({ operation, agent }) => {
    const f = fixture();
    if (agent) {
      await f.snapshot.handle(JSON.stringify({ executionId: ownerId }));
    }
    const abort = new AbortController();
    const live = new AbortController().signal;
    const first = await f.computer.openDesktop!({ signal: abort.signal, assertCurrent: () => {} });
    const second = await f.computer.openDesktop!({ signal: live, assertCurrent: () => {} });
    const held = f.holdNext();
    const pending =
      operation === "input"
        ? first.act({ action: "key", keys: "Return" }, abort.signal)
        : operation === "command snapshot"
          ? f.snapshot.handle("{}", undefined, {
              signal: abort.signal,
              sendNodeEvent: async () => {},
            })
          : first.snapshot(abort.signal);
    const outcome = pending.catch((error: unknown) => error);
    const id = await held;
    const reason = new Error("viewer retired");
    abort.abort(reason);
    await first.close("viewer-hidden");
    expect(f.client.isAvailable()).toBe(true);
    expect(f.process.child.kill).not.toHaveBeenCalled();
    expect(await second.snapshot(live)).toEqual({ ...frame, referenceWidth: 1600 });
    if (agent) {
      await expect(f.snapshot.handle(JSON.stringify({ executionId: ownerId }))).resolves.toBe(
        JSON.stringify(frame),
      );
    }
    const before = f.requests().length;
    await expect(first.act({ action: "key", keys: "Return" }, live)).rejects.toBe(reason);
    expect(f.requests()).toHaveLength(before);
    f.reply(id, operation === "input" ? { ok: true } : frame);
    if (operation === "input") {
      // Retirement cannot undo input the driver already accepted.
      expect(await outcome).toEqual({ ok: true });
    } else {
      expect(await outcome).toBe(reason);
    }
    expect(f.requests()).toHaveLength(before);
    expect(f.openExecution).toHaveBeenCalledOnce();
    await second.close("viewer-hidden");
    expect(f.close).toHaveBeenCalledTimes(agent ? 0 : 1);
    if (agent) {
      await f.computer.handle(
        JSON.stringify({ executionId: ownerId, action: "__close_execution" }),
      );
      expect(f.close).toHaveBeenCalledOnce();
    }
  },
);
