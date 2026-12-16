import { describe, expect, it, vi } from "vitest";
import { runNodeWorkerSandboxExec } from "./node-worker-sandbox-exec.js";

const request = {
  gatewayNamespace: "gateway-0123456789abcdef0123456789abcdef",
  environmentId: "environment-1",
  sessionId: "session-1",
  sessionKey: "agent:main:session-1",
  ownerEpoch: 1,
  workspaceDir: "/srv/workspace",
  cwd: "/srv/workspace",
  argv: ["true"],
  env: {},
  stdin: "pipe-closed",
  pty: false,
};

function run(isolation: string | undefined) {
  const acquireManagedWorkspaceAsync = vi.fn(async () => {
    throw new Error("workspace must not be acquired");
  });
  const result = runNodeWorkerSandboxExec({
    paramsJSON: JSON.stringify(request),
    io: {
      signal: new AbortController().signal,
      emitChunk: async () => {},
      onInput: () => {},
      frames: { send: async () => {}, onMessage: () => () => {} },
    },
    workspace: { acquireManagedWorkspaceAsync },
    readPolicy: () => ({ security: "full", isolation }),
  });
  return { result, acquireManagedWorkspaceAsync };
}

describe("node sandbox exec isolation", () => {
  it.each(["filesystem", "container"])(
    "refuses before touching the workspace when worker isolation is %s",
    async (isolation) => {
      const { result, acquireManagedWorkspaceAsync } = run(isolation);
      await expect(result).rejects.toThrow(
        `UNAVAILABLE: This device isolates sessions with nodeHost.workerRuns.isolation="${isolation}"`,
      );
      expect(acquireManagedWorkspaceAsync).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "none"])("admits isolation %s to the workspace", async (isolation) => {
    const { result, acquireManagedWorkspaceAsync } = run(isolation);
    await expect(result).rejects.toThrow("workspace must not be acquired");
    expect(acquireManagedWorkspaceAsync).toHaveBeenCalledOnce();
  });
});
