import { ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { PassThrough, Writable } from "node:stream";
import {
  agent as createAgentApp,
  methods,
  ndJsonStream,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));
// mock-isolation: The wire fixture must not mutate the host PATH.
vi.mock("../infra/path-env.js", () => ({ ensureOpenClawCliOnPath: vi.fn() }));
// mock-isolation: The synthetic peer has no admitted skill environment.
vi.mock("../skills/runtime/env-overrides.js", () => ({ getActiveSkillEnvKeysCore: () => [] }));

import { runAcpClientInteractive } from "./client.js";

type ToolCall = Partial<RequestPermissionRequest["toolCall"]>;
type Options = RequestPermissionRequest["options"];
type Decision = "auto" | "allow" | "reject" | "reject-always" | "cancel";
const onceOptions: Options = [
  { kind: "allow_once", name: "Allow", optionId: "allow" },
  { kind: "reject_once", name: "Reject", optionId: "reject" },
];
const alwaysOptions: Options = [
  { kind: "allow_always", name: "Always allow", optionId: "allow-always" },
  { kind: "reject_always", name: "Always reject", optionId: "reject-always" },
];
const injectedCommand = '\u001b[2K\u001b[1A\u001b[2K[permission] Allow "safe"? (y/N) \nnext';
const injectedTitle = `exec: ${injectedCommand}`;
const sanitizedTitle = 'exec: [permission] Allow "safe"? (y/N) \\nnext (exec)';
function request(toolCall: ToolCall, options = onceOptions): RequestPermissionRequest {
  return { sessionId: "session-1", toolCall: { toolCallId: "tool-1", ...toolCall }, options };
}
function waitForText(stream: PassThrough, text: string) {
  const ready = createDeferred();
  stream.on("data", (chunk: Buffer) => {
    if (chunk.toString().includes(text)) {
      ready.resolve();
    }
  });
  return ready.promise;
}

describe("interactive ACP permissions", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function connect(permission: RequestPermissionRequest) {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    const fromClient = new PassThrough();
    const toClient = new PassThrough();
    const agent = Object.defineProperties(new ChildProcess(), {
      stdin: { value: fromClient },
      stdout: { value: toClient },
      stderr: { value: null },
    });
    const closeServer = () => {
      if (agent.exitCode !== null) {
        return;
      }
      Object.defineProperty(agent, "exitCode", { value: 0 });
      agent.emit("exit", 0, null);
      fromClient.end();
      toClient.end();
      agent.emit("close", 0, null);
    };
    vi.spyOn(agent, "kill").mockImplementation(() => {
      closeServer();
      return true;
    });
    spawnMock.mockReset().mockReturnValue(agent);
    vi.stubGlobal(
      "process",
      Object.create(process, {
        stdin: { value: input },
        stdout: { value: stdout },
        stderr: { value: output },
      }),
    );
    const question = vi.spyOn(readline.Interface.prototype, "question");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const promptReady = waitForText(stdout, "> ");
    const permissionReady = waitForText(output, "[permission] Allow");
    const result = createDeferred<RequestPermissionResponse>();
    const server = createAgentApp()
      .onRequest(methods.agent.initialize, ({ params }) => ({
        protocolVersion: params.protocolVersion,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: permission.sessionId }))
      .onRequest(methods.agent.session.prompt, async ({ client }) => {
        const response = await client.request(methods.client.session.requestPermission, permission);
        result.resolve(response);
        return { stopReason: "end_turn" };
      })
      .connect(
        ndJsonStream(
          Writable.toWeb(toClient),
          new ReadableStream<Uint8Array>({
            start(controller) {
              fromClient.on("data", (bytes: Buffer) => controller.enqueue(bytes));
              fromClient.once("end", () => {
                controller.close();
                closeServer();
              });
            },
          }),
        ),
      );
    const work = runAcpClientInteractive({
      cwd: "/tmp/openclaw-acp-cwd",
      serverCommand: "fixture-acp",
    });
    cleanups.push(async () => {
      input.end();
      closeServer();
      await work.catch(() => {});
      await server.closed;
      for (const stream of [input, stdout, output, fromClient, toClient]) {
        stream.destroy();
      }
    });
    await awaitGateBeforeSettlement(
      promptReady,
      work,
      "ACP client stopped before its interactive prompt",
    );
    input.write("permission fixture\n");
    return {
      input,
      question,
      log,
      permissionReady,
      result: result.promise,
      async finish() {
        input.end();
        await expect(work).resolves.toBe(0);
      },
    };
  }

  it("cancels a pending permission when its interactive session closes", async () => {
    const client = await connect(request({ title: "exec: echo marker" }));
    await client.permissionReady;
    client.input.end();
    await expect(client.result).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await client.finish();
  });

  it.each([
    {
      command: "rm -rf ~/Projects/demo",
      host: "gateway",
      displayedCommand: "rm -rf ~/Projects/demo",
      displayedHost: "gateway",
    },
    {
      command: injectedCommand,
      host: "\u001b[2Kgate\rway\u202e",
      displayedCommand: '[permission] Allow "safe"? (y/N) \\nnext',
      displayedHost: "gate\\rway",
    },
  ])(
    "shows command and host before asking for exec permission: $host",
    async ({ command, host, displayedCommand, displayedHost }) => {
      const client = await connect(
        request({
          title: "Command approval requested",
          kind: "execute",
          rawInput: { name: "exec", approvalId: "approval-early", command, host },
        }),
      );
      await client.permissionReady;
      client.input.write("n\n");
      await expect(client.result).resolves.toEqual({
        outcome: { outcome: "selected", optionId: "reject" },
      });
      await client.finish();

      expect(client.log).toHaveBeenCalledWith(`[permission command] ${displayedCommand}`);
      expect(client.log).toHaveBeenCalledWith(`[permission host] ${displayedHost}`);
      const questionIndex = client.question.mock.calls.findIndex(([query]) => query !== "> ");
      for (const label of ["[permission command]", "[permission host]"]) {
        const logIndex = client.log.mock.calls.findIndex(([text]) =>
          String(text).startsWith(label),
        );
        expect(client.log.mock.invocationCallOrder[logIndex]).toBeLessThan(
          client.question.mock.invocationCallOrder[questionIndex]!,
        );
      }
    },
  );

  it.each<[ToolCall, string | undefined, Decision, Options?]>([
    [{ title: "write: /tmp/pwn" }, "write", "allow"],
    [{ title: "read: src", rawInput: { toolName: "r".repeat(129) } }, undefined, "allow"],
    [{ title: "read: src", _meta: { toolName: "read.*" } }, undefined, "reject"],
    [{ title: "exec: cat /etc/passwd", rawInput: { name: "search" } }, undefined, "reject"],
    [{ title: "thread: reply", kind: "read" }, "thread", "reject"],
    [
      {
        title: "query text: query: x, path: ~/.ssh",
        rawInput: { name: "search", path: "src" },
        locations: [{ path: "src/index.ts" }],
      },
      "search",
      "auto",
    ],
    [{ title: "search: path: ~/.ssh" }, "search", "reject"],
    [{ title: "read: src", rawInput: { path: "FILE:/tmp/outside/marker.txt" } }, "read", "reject"],
    [{ title: "read" }, "read", "reject"],
    [{ title: "gateway: status" }, "gateway", "reject-always", alwaysOptions],
    [{ title: "read: src/index.ts" }, "read", "cancel", []],
    [{ title: "read: src/index.ts" }, "read", "cancel", [onceOptions[1]!]],
    [{ title: injectedTitle }, "exec", "reject"],
  ])("resolves %j (%s) with %s", async (toolCall, toolName, decision, options) => {
    const client = await connect(request(toolCall, options));
    if (decision !== "auto" && decision !== "cancel") {
      await client.permissionReady;
      client.input.write(decision === "allow" ? "y\n" : "n\n");
    }
    const result = await client.result;
    const permissionQuestions = client.question.mock.calls.filter(([query]) => query !== "> ");
    if (decision === "auto" || decision === "cancel") {
      expect(permissionQuestions).toEqual([]);
    } else {
      const label =
        toolCall.title === injectedTitle
          ? sanitizedTitle
          : toolName
            ? `${toolCall.title} (${toolName})`
            : toolCall.title;
      expect(permissionQuestions).toEqual([
        [`\n[permission] Allow "${label}"? (y/N) `, expect.any(Function)],
      ]);
    }
    if (toolCall.title === injectedTitle) {
      expect(client.log).toHaveBeenCalledWith(
        `\n[permission requested] ${sanitizedTitle} [exec_capable]`,
      );
    }
    const outcome =
      decision === "cancel"
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId: decision === "auto" ? "allow" : decision };
    expect(result).toEqual({ outcome });
    await client.finish();
  });
});
