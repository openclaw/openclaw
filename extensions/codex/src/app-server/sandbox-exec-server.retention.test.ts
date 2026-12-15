import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { getCodexNativeProcessClient } from "./native-process-authority.js";
import { sandboxExecServerRegistry } from "./sandbox-exec-server-registry.js";
import {
  ensureCodexSandboxExecServerEnvironment,
  releaseCodexSandboxExecServerEnvironment,
} from "./sandbox-exec-server.js";
import {
  createSandboxContext,
  openSocket,
  readUntilClosed,
  rpc,
  waitForSocketClose,
} from "./sandbox-exec-server.test-helpers.js";
import { createClientHarness } from "./test-support.js";

afterEach(() => sandboxExecServerRegistry.closeAll());

function clientHarness(registrationFails = false) {
  let execServerUrl = "";
  const harness = createClientHarness({
    autoEmitExit: false,
    onWrite(line, send) {
      const request = JSON.parse(line) as {
        id: number;
        method: string;
        params: { execServerUrl: string };
      };
      expect(request.method).toBe("environment/add");
      execServerUrl = request.params.execServerUrl;
      send(
        registrationFails
          ? { id: request.id, error: { code: -32603, message: "registration failed" } }
          : { id: request.id, result: {} },
      );
    },
  });
  return {
    ...harness,
    url: () => execServerUrl,
    exit: () => harness.process.emit("exit", 0, null),
  };
}

describe("sandbox exec-server client lifetime", () => {
  it("keeps the selected endpoint and background output through successor turns", async () => {
    const owner = clientHarness();
    let firstActive = true;
    const sandbox = createSandboxContext({
      buildExecSpec: async () => {
        if (!firstActive) {
          throw new Error("First run is no longer active");
        }
        return {
          argv: [
            process.execPath,
            "-e",
            'process.stdin.once("data", () => process.stdout.write("retained output", () => process.exit(0)))',
          ],
          env: { PATH: process.env.PATH },
          stdinMode: "pipe-open",
        };
      },
    });
    const first = await ensureCodexSandboxExecServerEnvironment({ client: owner.client, sandbox });
    const firstUrl = owner.url();
    const socket = await openSocket(firstUrl);
    try {
      await rpc(socket, "initialize", {});
      await rpc(socket, "process/start", {
        processId: "background",
        argv: ["ignored"],
        cwd: "file:///workspace",
        pipeStdin: true,
      });
      await releaseCodexSandboxExecServerEnvironment(sandbox, first);
      firstActive = false;
      const successor = createSandboxContext({
        buildExecSpec: async () => ({
          argv: [process.execPath, "-e", 'process.stdout.write("successor output")'],
          env: { PATH: process.env.PATH },
          stdinMode: "pipe-closed",
        }),
      });
      const second = await ensureCodexSandboxExecServerEnvironment({
        client: owner.client,
        sandbox: successor,
      });
      expect(second?.environmentId).not.toBe(first?.environmentId);
      expect(owner.url()).not.toBe(firstUrl);
      const nextSocket = await openSocket(owner.url());
      try {
        await rpc(nextSocket, "initialize", {});
        await rpc(nextSocket, "process/start", {
          processId: "successor",
          argv: ["ignored"],
          cwd: "file:///workspace",
        });
        const next = await readUntilClosed(nextSocket, "successor");
        expect(next.exitCode).toBe(0);
        expect(
          next.chunks?.map(({ chunk }) => Buffer.from(chunk, "base64").toString()).join(""),
        ).toBe("successor output");
      } finally {
        nextSocket.close();
      }
      await expect(
        rpc(socket, "process/write", {
          processId: "background",
          chunk: Buffer.from("finish").toString("base64"),
        }),
      ).resolves.toEqual({ status: "accepted" });
      const result = await readUntilClosed(socket, "background");
      expect(result.exitCode).toBe(0);
      expect(
        result.chunks?.map(({ chunk }) => Buffer.from(chunk, "base64").toString()).join(""),
      ).toBe("retained output");
      await releaseCodexSandboxExecServerEnvironment(successor, second);
      owner.client.close();
      await expect(rpc(socket, "environment/status", {})).resolves.toEqual({ status: "ready" });
      const closed = waitForSocketClose(socket);
      owner.exit();
      await closed;
      await expect(openSocket(firstUrl)).rejects.toThrow();
    } finally {
      socket.close();
      owner.exit();
    }
  });

  it.each(["websocket", "unix"] as const)(
    "shares one port while retaining each external %s sandbox after connection exit",
    async (transport) => {
      const scope = new AsyncLocalStorage<string>();
      const endpoints = [];
      for (const name of ["first", "second", "third"]) {
        const owner = clientHarness();
        const sandbox = createSandboxContext({
          readFile: async () => Buffer.from(`${name}:${scope.getStore()}`),
        });
        await scope.run(name, () =>
          ensureCodexSandboxExecServerEnvironment({
            client: owner.client,
            sandbox,
            appServerStartOptions: {
              transport,
              url: "ws://127.0.0.1:12345",
              command: "codex",
              args: [],
              headers: {},
            },
          }),
        );
        await releaseCodexSandboxExecServerEnvironment(sandbox);
        owner.exit();
        endpoints.push({ name, url: new URL(owner.url()) });
      }
      expect(new Set(endpoints.map(({ url }) => url.port)).size).toBe(1);
      const closed = [];
      for (const { name, url } of endpoints) {
        const socket = await openSocket(url.href);
        closed.push(waitForSocketClose(socket));
        await rpc(socket, "initialize", {});
        await expect(
          rpc(socket, "fs/readFile", { path: "file:///workspace/test.txt" }),
        ).resolves.toEqual({ dataBase64: Buffer.from(`${name}:${name}`).toString("base64") });
      }
      const first = endpoints[0]?.url.href;
      assert.isDefined(first);
      await expect(openSocket(`${first}/unknown`)).rejects.toThrow(
        "Unexpected server response: 401",
      );
      await sandboxExecServerRegistry.closeAll();
      await Promise.all(closed);
      await expect(openSocket(first)).rejects.toThrow();
    },
  );

  it("does not reuse a listener capability in another sandbox", async () => {
    const owner = clientHarness();
    const first = createSandboxContext({});
    const second = createSandboxContext({});
    second.runtimeId = "another-sandbox-runtime";
    try {
      await ensureCodexSandboxExecServerEnvironment({
        client: owner.client,
        sandbox: first,
        requireProcessAuthority: true,
      });
      const firstUrl = new URL(owner.url());
      await releaseCodexSandboxExecServerEnvironment(first);
      await ensureCodexSandboxExecServerEnvironment({
        client: owner.client,
        sandbox: second,
        requireProcessAuthority: true,
      });
      const currentUrl = new URL(owner.url());
      for (const path of [firstUrl.pathname, getCodexNativeProcessClient(owner.client).authPath]) {
        await expect(openSocket(new URL(path, currentUrl).href)).rejects.toThrow(
          "Unexpected server response: 401",
        );
      }
      const socket = await openSocket(currentUrl.href);
      try {
        await expect(rpc(socket, "initialize", {})).resolves.toEqual({
          sessionId: expect.any(String),
        });
        await expect(
          rpc(socket, "process/start", {
            processId: "unadmitted",
            argv: ["true"],
            cwd: "file:///workspace",
            metadata: { threadId: "unknown", toolCallId: "unknown" },
          }),
        ).rejects.toThrow("no admitted native command");
      } finally {
        socket.close();
      }
    } finally {
      owner.exit();
    }
  });

  it.each(["last client exit", "registration failure", "registry close"] as const)(
    "retires client subscriptions on %s",
    async (outcome) => {
      const owner = clientHarness(outcome === "registration failure");
      const peer = clientHarness();
      const retained = new Set<Parameters<typeof owner.client.addTransportExitHandler>[0]>();
      const addHandler = owner.client.addTransportExitHandler.bind(owner.client);
      vi.spyOn(owner.client, "addTransportExitHandler").mockImplementation((handler) => {
        retained.add(handler);
        const unsubscribe = addHandler(handler);
        return () => {
          retained.delete(handler);
          unsubscribe();
        };
      });
      const sandbox = createSandboxContext({});
      const acquire = () =>
        ensureCodexSandboxExecServerEnvironment({
          client: owner.client,
          sandbox,
          requireProcessAuthority: true,
        });
      try {
        if (outcome === "registration failure") {
          await expect(acquire()).rejects.toThrow("registration failed");
          expect(retained.size).toBe(1);
          const socket = await openSocket(owner.url());
          socket.close();
          owner.exit();
        } else {
          await acquire();
          await releaseCodexSandboxExecServerEnvironment(sandbox);
          await acquire();
          await releaseCodexSandboxExecServerEnvironment(sandbox);
          expect(retained.size).toBe(1);
          if (outcome === "registry close") {
            await sandboxExecServerRegistry.closeAll();
          } else {
            await ensureCodexSandboxExecServerEnvironment({ client: peer.client, sandbox });
            await releaseCodexSandboxExecServerEnvironment(sandbox);
            owner.exit();
            const socket = await openSocket(peer.url());
            await expect(rpc(socket, "environment/status", {})).resolves.toEqual({
              status: "ready",
            });
            const closed = waitForSocketClose(socket);
            peer.exit();
            await closed;
          }
        }
        expect(retained.size).toBe(0);
        await vi.waitFor(() => expect(sandboxExecServerRegistry.servers.has(sandbox)).toBe(false));
      } finally {
        owner.exit();
        peer.exit();
      }
    },
  );
});
