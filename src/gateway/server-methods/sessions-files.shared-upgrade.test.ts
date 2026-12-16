import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { execContainer } from "../../agents/sandbox/container-engine.js";
import { acquireSandboxGatewayOwner } from "../../agents/sandbox/registry.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createMcpAppWorkspaceUploadProvider } from "../mcp-app-form-resources.js";
import { prepareMcpAppHostFile } from "../mcp-app-host-files.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { execOpenPath } from "./open-path.js";
import { sessionsFilesHandlers } from "./sessions-files.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../agents/sandbox/container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/container-engine.js")>()),
  execContainer: vi.fn(),
}));
vi.mock("../../agents/sandbox/docker-mount-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sandbox/docker-mount-source.js")>()),
  resolveDockerSourceNamespace: async () => undefined,
}));
vi.mock("./open-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./open-path.js")>()),
  execOpenPath: vi.fn(),
}));

afterEach(() => vi.unstubAllEnvs());

it.each(["list", "get", "reveal", "app", "upload"] as const)(
  "copies legacy shared files before the first workspace %s request",
  async (first) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      using owner = acquireSandboxGatewayOwner(state.stateDir);
      owner.assertCurrent();
      vi.stubEnv("DOCKER_HOST", "unix:///tmp/openclaw-files-upgrade-test.sock");
      vi.stubEnv("DOCKER_CONTEXT", "");
      vi.mocked(execContainer)
        .mockReset()
        .mockImplementation(async (_engine, args) => {
          if (args[0] === "info") {
            return { stdout: "files-upgrade-daemon", stderr: "", code: 0 };
          }
          if (args[0] === "ps") {
            return { stdout: "", stderr: "", code: 0 };
          }
          throw new Error(`Unexpected container command: ${args[0]}`);
        });
      const workspaceRoot = state.path("legacy-sandboxes");
      vi.mocked(execOpenPath)
        .mockReset()
        .mockImplementation(async (command) => {
          expect(command.args).toEqual([path.join(workspaceRoot, "shared-a4d26868")]);
          expect(await fs.readFile(path.join(command.args[0]!, "notes.txt"), "utf8")).toBe(
            "existing shared work",
          );
        });
      await fs.mkdir(workspaceRoot);
      await fs.writeFile(path.join(workspaceRoot, "notes.txt"), "existing shared work");
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            sandbox: { mode: "all", scope: "shared", workspaceAccess: "none", workspaceRoot },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const sessionKey = "agent:main:shared-files-upgrade";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "shared-files-upgrade", updatedAt: 1 },
      );
      const request = async (operation: "list" | "get" | "reveal") => {
        const method = `sessions.files.${operation}`;
        const respond = vi.fn();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: method,
            method,
            params: {
              ...(operation === "reveal" ? { key: sessionKey } : { sessionKey }),
              ...(operation === "get" ? { path: "notes.txt" } : {}),
            },
          },
          client: null,
          context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
          respond,
          isWebchatConnect: () => false,
          extraHandlers: sessionsFilesHandlers,
        });
        expect(respond).toHaveBeenCalledOnce();
        expect(respond.mock.calls[0]?.[2]).toBeUndefined();
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1];
      };
      const appOptions: GatewayRequestHandlerOptions = {
        req: { type: "req", id: "app-file", method: "mcp.app.view", params: {} },
        params: {},
        client: null,
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        respond: vi.fn(),
        isWebchatConnect: () => false,
      };
      const initial =
        first === "app"
          ? await prepareMcpAppHostFile(appOptions, {
              sessionKey,
              agentId: "main",
              path: "notes.txt",
            })
          : first === "upload"
            ? await createMcpAppWorkspaceUploadProvider({
                workspaceDir: path.join(workspaceRoot, "shared-a4d26868"),
                sessionKey,
                agentId: "main",
                assertCurrent: owner.assertCurrent,
              })({
                options: appOptions,
                kind: "file",
                files: [{ name: "new.txt", mimeType: "text/plain", data: Buffer.from("new work") }],
                assertCurrent: owner.assertCurrent,
              })
            : await request(first);
      if (first === "reveal") {
        expect(initial).toEqual({ ok: true, path: path.join(workspaceRoot, "shared-a4d26868") });
        expect(execOpenPath).toHaveBeenCalledOnce();
      }
      expect(
        await fs.readFile(path.join(workspaceRoot, "shared-a4d26868", "notes.txt"), "utf8"),
      ).toBe("existing shared work");
      expect(await request("get")).toMatchObject({ file: { content: "existing shared work" } });
      expect(await fs.readFile(path.join(workspaceRoot, "notes.txt"), "utf8")).toBe(
        "existing shared work",
      );
      expect(
        vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps"),
      ).toHaveLength(1);
    });
  },
);
