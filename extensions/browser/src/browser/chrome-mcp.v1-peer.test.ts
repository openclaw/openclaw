import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenAsyncKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBrowserPlugin } from "../../plugin-registration.js";
import { stopBrowserControlService } from "../control-service.js";
import { withChromeMcpLease } from "./chrome-mcp-routing.js";
import { closeChromeMcpSession, getChromeMcpPid } from "./chrome-mcp-session.js";

const peer = fileURLToPath(new URL("./chrome-mcp.v1-peer.fixture.mjs", import.meta.url));

function registerBrowser() {
  const disposals: Array<() => void | Promise<void>> = [];
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const api = createTestPluginApi({
    runtime: createPluginRuntimeMock({
      state: {
        openKeyedStore: <T>(options: OpenAsyncKeyedStoreOptions) =>
          createPluginStateKeyedStoreForTests<T>("browser", options),
      },
    }),
    registerTool,
  });
  api.lifecycle.onDispose = (dispose) => {
    disposals.push(dispose);
    return () => {};
  };
  registerBrowserPlugin(api);
  const factory = registerTool.mock.calls[0]?.[0];
  assert(typeof factory === "function", "expected a browser tool factory");
  const tool = factory({});
  assert(tool && !Array.isArray(tool), "expected a single browser tool");
  return {
    tool,
    dispose: async () => {
      for (const dispose of disposals.toReversed()) {
        await dispose();
      }
    },
  };
}

describe("Chrome MCP v1 stdio interoperability", () => {
  let state: OpenClawTestState;
  let profile: string;

  beforeEach(async () => {
    state = await createOpenClawTestState({ prefix: "chrome-mcp-v1-peer-" });
    profile = state.root;
  });

  afterEach(async () => {
    try {
      await closeChromeMcpSession(profile);
    } finally {
      await state.cleanup();
    }
  });

  const options = (mode = "plain") => ({
    command: process.execPath,
    args: [peer, state.stateDir, mode],
  });
  const events = async (): Promise<
    Array<{ event: string; pid?: number; cursor?: string | null; name?: string }>
  > => JSON.parse(await fs.readFile(state.statePath("events.json"), "utf8"));

  it("keeps the first catalog page and validates its tool outputs", async () => {
    await withChromeMcpLease(profile, options(), {}, async ({ callTool }) => {
      await expect(callTool("fixture.echo", {})).resolves.toMatchObject({
        structuredContent: { value: "first-page-result" },
      });
      await expect(callTool("fixture.echo", { invalid: true })).rejects.toThrow(
        /output|schema|valid/i,
      );
    });
    expect((await events()).filter(({ event }) => event === "list")).toEqual([
      { event: "list", cursor: null },
    ]);
    expect((await events()).filter(({ event }) => event === "call")).toEqual([
      { event: "call", name: "fixture.echo" },
      { event: "call", name: "fixture.echo" },
    ]);
    expect(getChromeMcpPid(profile)).toBeNull();
  });

  it("does not discover navigation tools on a later catalog page", async () => {
    await expect(
      withChromeMcpLease(profile, options("navigation-second"), {}, async () => {
        throw new Error("A page-two navigation tool must not admit an operation");
      }),
    ).rejects.toThrow("did not expose the expected navigation tools");
    expect((await events()).filter(({ event }) => event === "list")).toEqual([
      { event: "list", cursor: null },
    ]);
    expect(getChromeMcpPid(profile)).toBeNull();
  });

  it("closes the real server and its descendant before releasing the profile", async () => {
    await withChromeMcpLease(profile, options("descendant"), {}, async ({ listTargets }) => {
      expect(await listTargets()).toMatchObject([
        { page: { id: 1, url: "https://example.test/" } },
      ]);
    });
    const pids = (await events()).flatMap(({ pid }) => (pid ? [pid] : []));
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).not.toThrow();
    }
    await expect(closeChromeMcpSession(profile)).resolves.toBe(true);
    for (const pid of pids) {
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    }
    expect(getChromeMcpPid(profile)).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "closes the server when the registration that started it is disposed",
    async () => {
      const command = state.statePath("peer.mjs");
      await fs.writeFile(
        command,
        `#!${process.execPath}
process.env.MCP_PEER_STATE_DIR = ${JSON.stringify(state.stateDir)};
await import(${JSON.stringify(pathToFileURL(peer).href)});
`,
        { mode: 0o755 },
      );
      setRuntimeConfigSnapshot({
        browser: {
          profiles: {
            user: {
              driver: "existing-session",
              attachOnly: true,
              color: "#00AA00",
              mcpCommand: command,
            },
          },
        },
      });
      try {
        const owner = registerBrowser();
        await owner.tool.execute("tabs", { action: "tabs", profile: "user" });
        const pid = (await events()).find(({ event }) => event === "started")?.pid;
        assert(pid, "expected a Chrome MCP server process");

        await registerBrowser().dispose();
        expect(() => process.kill(pid, 0)).not.toThrow();

        await owner.dispose();
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      } finally {
        await stopBrowserControlService();
        clearRuntimeConfigSnapshot();
      }
    },
  );
});
