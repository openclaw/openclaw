import { once } from "node:events";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { createCodexNodeWorkspaceEnvironment } from "./node-app-server-workspace-environment.js";

async function openSocket(url: string, origin?: string): Promise<WebSocket> {
  const socket = new WebSocket(url, { origin });
  await once(socket, "open");
  return socket;
}

it("refuses unavailable worker execution routes before the WebSocket upgrade", async () => {
  const controller = new AbortController();
  const environment = await createCodexNodeWorkspaceEnvironment({
    workspace: { workspaceDir: "/workspace", homeDir: "/home/worker", release: () => {} },
    signal: controller.signal,
    assertExecAuthorized: () => {},
  });
  try {
    await expect(openSocket(new URL("/wrong", environment.url).href)).rejects.toThrow(
      "Unexpected server response: 401",
    );
    await expect(openSocket(environment.url, "http://127.0.0.1")).rejects.toThrow(
      "Unexpected server response: 401",
    );
    controller.abort();
    await expect(openSocket(environment.url)).rejects.toThrow("Unexpected server response: 401");
  } finally {
    await environment.close();
  }
});
