import fs from "node:fs/promises";
import path from "node:path";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.js";
import { readOutboundMediaFile } from "./bounded-read-file.js";
import { buildOutboundMediaLoadOptions } from "./load-options.js";
import { getDefaultMediaLocalRoots } from "./local-roots.js";
import {
  resolveAgentScopedHostOutboundMediaAccess,
  resolveAgentScopedOutboundMediaAccess,
} from "./read-capability.js";
import { loadWebMediaRaw } from "./web-media.js";

const channelPluginMocks = vi.hoisted(() => ({
  getLoadedChannelPlugin: vi.fn<
    () =>
      | {
          groups?: {
            resolveToolPolicy?: (params: unknown) => { deny?: string[]; allow?: string[] };
          };
        }
      | undefined
  >(() => undefined),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("../channels/plugins/index.js", () => ({
  getChannelPlugin: () => undefined,
  getLoadedChannelPlugin: channelPluginMocks.getLoadedChannelPlugin,
}));

describe("resolveAgentScopedOutboundMediaAccess", () => {
  afterEach(() => {
    __setFsSafeTestHooksForTest(undefined);
    vi.unstubAllEnvs();
    channelPluginMocks.getLoadedChannelPlugin.mockReset();
  });

  it("keeps the native media opener exclusive to host access", () => {
    const params = {
      cfg: { tools: { allow: ["read"] } } satisfies OpenClawConfig,
      workspaceDir: "/tmp/openclaw-home/workspace-main",
    };
    const result = resolveAgentScopedOutboundMediaAccess(params);
    expect(result).not.toHaveProperty("openFile");
    expect(resolveAgentScopedHostOutboundMediaAccess(params).openFile).toBeTypeOf("function");
  });

  it("reads from the selected workspace", async () => {
    const base = tempDirs.make("media-workspace-selection-");
    const selected = path.join(base, "selected");
    const sibling = path.join(base, "sibling");
    for (const directory of [selected, sibling]) {
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, "report.txt"), path.basename(directory));
    }
    const result = resolveAgentScopedOutboundMediaAccess({ cfg: {}, workspaceDir: selected });
    expect(result.workspaceDir).toBe(selected);
    const bytes = await readOutboundMediaFile(result.readFile!, "report.txt", { maxBytes: 1024 });
    expect(bytes.toString()).toBe("selected");
    await expect(
      readOutboundMediaFile(result.readFile!, path.join(sibling, "report.txt"), {
        maxBytes: 1024,
      }),
    ).rejects.toThrow(/not under an allowed directory/i);
  });

  it("sends with a supplied access as decided, without adding the workspace back", () => {
    const workspaceDir = "/tmp/openclaw-home/workspace-main";
    const decided = { localRoots: ["/tmp/openclaw-home/managed"], workspaceDir };
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg: { tools: { allow: ["read"] } },
      sessionKey: "agent:main:main",
      mediaAccess: decided,
      mediaSources: [`${workspaceDir}/plans.txt`],
    });
    expect(result.readFile).toBeUndefined();
    expect(result.localRoots).toContain("/tmp/openclaw-home/managed");
    expect(result.localRoots).not.toContain(workspaceDir);
  });

  it("carries the configured hostname deny list into plugin media downloads", async () => {
    const cfg = {
      tools: { web: { fetch: { ssrfPolicy: { blockedHostnames: ["blocked.example"] } } } },
    } as OpenClawConfig;
    const fetchMock = vi.fn(async () => new Response("bytes"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      for (const allowHostWorkspace of [true, false]) {
        const mediaAccess = resolveAgentScopedOutboundMediaAccess({
          cfg,
          allowHostWorkspace,
          mediaSources: ["https://blocked.example/pic.png"],
        });
        expect(mediaAccess.blockedHostnames).toEqual(["blocked.example"]);
        await expect(
          loadWebMediaRaw(
            "https://blocked.example/pic.png",
            buildOutboundMediaLoadOptions({ maxBytes: 1024, mediaAccess }),
          ),
        ).rejects.toThrow(/configured blocklist/);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps explicit workspaceDir in localRoots when agent id is unavailable", () => {
    const workspaceDir = "/tmp/openclaw-home/workspace-xiaoqian";
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        tools: {
          fs: { workspaceOnly: true },
        },
      } as OpenClawConfig,
      workspaceDir,
      mediaSources: [`${workspaceDir}/report.html`],
    });

    expect(result.localRoots).toContain(workspaceDir);
    expect(result.workspaceDir).toBe(workspaceDir);
  });

  it("does not enable host reads when sender group policy denies read", () => {
    const cfg: OpenClawConfig = {
      tools: {
        allow: ["read"],
      },
      channels: {
        requestchat: {
          groups: {
            ops: {
              toolsBySender: {
                "id:attacker": {
                  deny: ["read"],
                },
              },
            },
          },
        },
      },
    };

    const result = resolveAgentScopedOutboundMediaAccess({
      cfg,
      sessionKey: "agent:main:requestchat:group:ops",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
      requesterSenderId: "attacker",
    });

    expect(result.readFile).toBeUndefined();
    expect(result.localRoots).not.toContain("/Users/peter/Pictures");
  });

  it("applies the requester's group policy in a session whose key names no group", () => {
    const cfg: OpenClawConfig = {
      tools: { allow: ["read"] },
      channels: { requestchat: { groups: { ops: { tools: { deny: ["read"] } } } } },
    };
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg,
      sessionKey: "agent:main:main",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
      requesterOrigin: {
        sessionKey: "agent:main:main",
        messageProvider: "requestchat",
        chatType: "group",
        groupId: "ops",
        senderId: "member",
      },
    });

    expect(result.readFile).toBeUndefined();
    expect(result.localRoots).not.toContain("/Users/peter/Pictures");
  });

  it.each([
    {
      name: "global sender id",
      cfg: {
        tools: {
          allow: ["read"],
          toolsBySender: { "id:attacker": { deny: ["read"] } },
        },
      } as OpenClawConfig,
      identity: { messageProvider: "requestchat", requesterSenderId: "attacker" },
    },
    {
      name: "agent sender username",
      cfg: {
        tools: { allow: ["read"] },
        agents: {
          entries: {
            restricted: {
              workspace: "/tmp/restricted-workspace",
              tools: {
                toolsBySender: { "username:blocked-user": { deny: ["read"] } },
              },
            },
          },
        },
      } as OpenClawConfig,
      identity: {
        agentId: "restricted",
        messageProvider: "requestchat",
        requesterSenderUsername: "blocked-user",
      },
    },
    {
      name: "session-derived channel sender id",
      cfg: {
        tools: {
          allow: ["read"],
          toolsBySender: { "channel:requestchat:attacker": { deny: ["read"] } },
        },
      } as OpenClawConfig,
      identity: {
        sessionKey: "agent:main:requestchat:group:ops",
        requesterSenderId: "attacker",
      },
    },
    {
      name: "sender wildcard",
      cfg: {
        tools: {
          allow: ["read"],
          toolsBySender: { "*": { deny: ["read"] } },
        },
      } as OpenClawConfig,
      identity: { messageProvider: "requestchat", requesterSenderId: "attacker" },
    },
    {
      name: "sender wildcard without identity",
      cfg: {
        tools: {
          allow: ["read"],
          toolsBySender: { "*": { deny: ["read"] } },
        },
      } as OpenClawConfig,
      identity: { messageProvider: "requestchat" },
    },
  ])("does not enable host reads for $name policy", ({ cfg, identity }) => {
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg,
      ...identity,
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });

    expect(result.readFile).toBeUndefined();
    expect(result.localRoots).not.toContain("/Users/peter/Pictures");
  });

  it("waives the sender wildcard for an owner turn on the internal surface", () => {
    const cfg: OpenClawConfig = {
      tools: {
        allow: ["read"],
        toolsBySender: { "*": { deny: ["read"] } },
      },
    };

    for (const identity of [
      // Production reply-media call sites omit the provider when the session key is set.
      { sessionKey: "agent:main:webchat:owner", senderIsOwner: true },
      { messageProvider: "webchat", senderIsOwner: true },
      // The Control UI's default main session has no channel segment; the surface the
      // Gateway authenticated is the fact that marks it as the internal surface.
      { sessionKey: "agent:main:main", requesterSurface: "webchat", senderIsOwner: true },
    ]) {
      const result = resolveAgentScopedOutboundMediaAccess({
        cfg,
        ...identity,
        requesterSenderId: "owner",
        mediaSources: ["/Users/peter/Pictures/photo.png"],
      });
      expect.soft(result.readFile).toBeTypeOf("function");
      expect.soft(result.localRoots).toContain(path.resolve("/Users/peter/Pictures"));
    }

    // A WebChat room session resolves the room policy under the same owner sender mode:
    // the room's toolsBySender wildcard is skipped, its ordinary tools policy is not.
    // A WebChat owner replying in an existing channel-room session resolves the room
    // policy under the same owner sender mode: its toolsBySender wildcard is skipped,
    // its ordinary tools policy is not.
    const roomCfg = {
      tools: { allow: ["read"] },
      channels: {
        telegram: {
          groups: {
            ops: {
              toolsBySender: { "*": { deny: ["read"] } },
            },
          },
        },
      },
    } as unknown as OpenClawConfig;
    const roomResult = resolveAgentScopedOutboundMediaAccess({
      cfg: roomCfg,
      sessionKey: "agent:main:telegram:group:ops",
      requesterSurface: "webchat",
      senderIsOwner: true,
      requesterSenderId: "owner",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });
    expect(roomResult.readFile).toBeTypeOf("function");
    expect(roomResult.localRoots).toContain(path.resolve("/Users/peter/Pictures"));

    const roomDenyCfg = {
      tools: { allow: ["read"] },
      channels: {
        telegram: {
          groups: {
            ops: {
              tools: { deny: ["read"] },
            },
          },
        },
      },
    } as unknown as OpenClawConfig;
    const roomDenyResult = resolveAgentScopedOutboundMediaAccess({
      cfg: roomDenyCfg,
      sessionKey: "agent:main:telegram:group:ops",
      requesterSurface: "webchat",
      senderIsOwner: true,
      requesterSenderId: "owner",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });
    expect(roomDenyResult.readFile).toBeUndefined();

    // A preserved external requester stays authoritative on a WebChat staging surface:
    // the admitted owner bit does not replace the originating sender's policy.
    const preservedOriginResult = resolveAgentScopedOutboundMediaAccess({
      cfg,
      sessionKey: "agent:main:webchat:owner",
      requesterSurface: "webchat",
      requesterOrigin: {
        sessionKey: "agent:main:requestchat:group:ops",
        messageProvider: "requestchat",
        senderId: "owner",
      },
      senderIsOwner: true,
      requesterSenderId: "owner",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });
    expect(preservedOriginResult.readFile).toBeUndefined();
  });

  it.each([
    {
      name: "a non-owner WebChat requester",
      identity: { sessionKey: "agent:main:webchat:guest", senderIsOwner: false },
    },
    {
      name: "an owner on an external channel",
      identity: { sessionKey: "agent:main:requestchat:group:ops", senderIsOwner: true },
    },
    {
      name: "a WebChat requester without the owner fact",
      identity: { sessionKey: "agent:main:webchat:owner" },
    },
    {
      name: "an owner on the main session with no authenticated surface",
      identity: { sessionKey: "agent:main:main", senderIsOwner: true },
    },
  ])("keeps the sender wildcard for $name", ({ identity }) => {
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        tools: {
          allow: ["read"],
          toolsBySender: { "*": { deny: ["read"] } },
        },
      } as OpenClawConfig,
      ...identity,
      requesterSenderId: "owner",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });

    expect(result.readFile).toBeUndefined();
    expect(result.localRoots).not.toContain(path.resolve("/Users/peter/Pictures"));
  });

  it("keeps host reads enabled when agent sender policy allows the requester", () => {
    const cfg: OpenClawConfig = {
      tools: {
        allow: ["read"],
        toolsBySender: { "*": { deny: ["read"] } },
      },
      agents: {
        entries: {
          trusted: {
            workspace: "/tmp/trusted-workspace",
            tools: { toolsBySender: { "id:trusted-user": {} } },
          },
        },
      },
    };

    const result = resolveAgentScopedOutboundMediaAccess({
      cfg,
      agentId: "trusted",
      messageProvider: "requestchat",
      requesterSenderId: "trusted-user",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });

    expect(result.readFile).toBeTypeOf("function");
    expect(result.localRoots).toContain("/Users/peter/Pictures");
  });

  it("blocks denied workspace attachments while preserving managed artifacts", async () => {
    const baseDir = tempDirs.make("openclaw-media-sender-policy-");
    const stateDir = path.join(baseDir, "state");
    const workspaceDir = path.join(baseDir, "workspace");
    const workspaceFile = path.join(workspaceDir, "private.bin");
    const managedFile = path.join(stateDir, "media", "tool-image-generation", "result.bin");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await fs.mkdir(path.dirname(managedFile), { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(workspaceFile, "private");
    await fs.writeFile(managedFile, "managed");
    const cfg: OpenClawConfig = {
      tools: {
        allow: ["read"],
        toolsBySender: { "id:attacker": { deny: ["read"] } },
      },
      agents: { entries: { restricted: { workspace: workspaceDir } } },
    };

    const workspaceReadFile = vi.fn(async () => Buffer.from("private"));
    const deniedAccess = resolveAgentScopedOutboundMediaAccess({
      cfg,
      agentId: "restricted",
      messageProvider: "requestchat",
      requesterSenderId: "attacker",
      mediaSources: [workspaceFile],
      workspaceMediaAccess: {
        localRoots: [workspaceDir],
        readFile: workspaceReadFile,
        workspaceDir,
      },
    });
    await expect(
      loadWebMediaRaw(workspaceFile, buildOutboundMediaLoadOptions({ mediaAccess: deniedAccess })),
    ).rejects.toThrow(/not under an allowed directory/i);
    expect(workspaceReadFile).not.toHaveBeenCalled();

    const managedAccess = resolveAgentScopedOutboundMediaAccess({
      cfg,
      agentId: "restricted",
      messageProvider: "requestchat",
      requesterSenderId: "attacker",
      mediaSources: [managedFile],
    });
    const loaded = await loadWebMediaRaw(
      managedFile,
      buildOutboundMediaLoadOptions({ mediaAccess: managedAccess }),
    );
    expect(loaded.buffer.toString()).toBe("managed");
  });

  it("keeps approved temp media readable with a workspace reader in workspace-only mode", async () => {
    const preferredTmpRoot = getDefaultMediaLocalRoots()[0];
    if (!preferredTmpRoot) {
      throw new Error("preferred temp media root is unavailable");
    }
    await fs.mkdir(preferredTmpRoot, { recursive: true });
    const tempMediaDir = tempDirs.make("workspace-only-media-", preferredTmpRoot);
    const workspaceDir = tempDirs.make("workspace-only-agent-");
    const tempMediaPath = path.join(tempMediaDir, "generated.txt");
    await fs.writeFile(tempMediaPath, "generated");
    const workspaceReadFile = vi.fn(async () => Buffer.from("workspace"));
    const access = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        tools: { allow: ["read"], fs: { workspaceOnly: true } },
      } as OpenClawConfig,
      workspaceDir,
      mediaSources: [tempMediaPath],
      workspaceMediaAccess: {
        localRoots: [workspaceDir],
        readFile: workspaceReadFile,
        workspaceDir,
      },
    });

    const loaded = await loadWebMediaRaw(
      tempMediaPath,
      buildOutboundMediaLoadOptions({ mediaAccess: access }),
    );
    expect(loaded.buffer.toString()).toBe("generated");
    expect(workspaceReadFile).not.toHaveBeenCalled();
  });

  it.each(["overlapping", "unrelated"] as const)(
    "enforces the approved temp boundary with missing sentinel directories and %s state",
    async (stateLocation) => {
      const preferredTmpRoot = getDefaultMediaLocalRoots()[0];
      if (!preferredTmpRoot) {
        throw new Error("preferred temp media root is unavailable");
      }
      await fs.mkdir(preferredTmpRoot, { recursive: true });
      const runtimeRoot = tempDirs.make(
        "media-missing-sentinels-",
        await fs.realpath(preferredTmpRoot),
      );
      const aliasParent = tempDirs.make("media-state-alias-");
      const aliasRoot = path.join(aliasParent, "runtime");
      await fs.symlink(runtimeRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");
      const stateDir = path.join(
        stateLocation === "overlapping" ? aliasRoot : aliasParent,
        "state",
      );
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      const workspaceDir = path.join(runtimeRoot, "state", "worktrees", "selected");
      const outsidePath = path.join(runtimeRoot, "sibling", "private.txt");
      await fs.mkdir(stateDir, { recursive: true });
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(path.dirname(outsidePath));
      await fs.writeFile(path.join(workspaceDir, "selected.txt"), "selected workspace");
      await fs.writeFile(outsidePath, "approved temp content");
      for (const sentinel of ["workspace", "sandboxes"]) {
        await expect(fs.stat(path.join(stateDir, sentinel))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      const mediaAccess = resolveAgentScopedOutboundMediaAccess({
        cfg: { tools: { fs: { workspaceOnly: true } } },
        workspaceDir,
        sessionWorkspaceDir: workspaceDir,
        workspaceOnly: true,
        mediaSources: [outsidePath],
      });
      const options = buildOutboundMediaLoadOptions({ mediaAccess });
      const selected = await loadWebMediaRaw(path.join(workspaceDir, "selected.txt"), options);
      expect(selected.buffer.toString()).toBe("selected workspace");
      if (stateLocation === "overlapping") {
        await expect(loadWebMediaRaw(outsidePath, options)).rejects.toMatchObject({
          code: "path-not-allowed",
        });
      } else {
        const approved = await loadWebMediaRaw(outsidePath, options);
        expect(approved.buffer.toString()).toBe("approved temp content");
      }
    },
  );

  it("rejects sibling sandbox media for a workspace-only agent", async () => {
    const baseDir = tempDirs.make("workspace-only-sibling-sandbox-");
    const stateDir = path.join(baseDir, "state");
    const workspaceDir = path.join(baseDir, "workspace-main");
    const siblingFile = path.join(stateDir, "sandboxes", "sibling", "secret.txt");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(path.dirname(siblingFile), { recursive: true });
    await fs.writeFile(siblingFile, "sibling-secret");

    const access = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        agents: { entries: { main: { workspace: workspaceDir } } },
        tools: { fs: { workspaceOnly: true } },
      } as OpenClawConfig,
      agentId: "main",
      workspaceDir,
      mediaSources: [siblingFile],
    });

    await expect(
      loadWebMediaRaw(siblingFile, buildOutboundMediaLoadOptions({ mediaAccess: access })),
    ).rejects.toThrow(/not under an allowed directory/i);
  });

  it("rejects a physical alias into a sibling sandbox", async () => {
    const baseDir = tempDirs.make("sibling-sandbox-alias-");
    const stateDir = path.join(baseDir, "state");
    const workspaceDir = path.join(baseDir, "workspace-main");
    const sessionWorkspaceDir = path.join(stateDir, "sandboxes", "active");
    const siblingDir = path.join(stateDir, "sandboxes", "sibling");
    const aliasDir = path.join(baseDir, "attachment-parent");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionWorkspaceDir, { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.writeFile(path.join(siblingDir, "secret.txt"), "sibling-secret");
    await fs.symlink(siblingDir, aliasDir, process.platform === "win32" ? "junction" : "dir");

    const source = path.join(aliasDir, "secret.txt");
    const access = resolveAgentScopedOutboundMediaAccess({
      cfg: { agents: { entries: { main: { workspace: workspaceDir } } } },
      agentId: "main",
      workspaceDir,
      sessionWorkspaceDir,
      mediaSources: [source],
    });

    await expect(
      loadWebMediaRaw(source, buildOutboundMediaLoadOptions({ mediaAccess: access })),
    ).rejects.toThrow(/not under an allowed directory/i);
  });

  it("allows media from the exact active session workspace", async () => {
    const baseDir = tempDirs.make("active-sandbox-media-");
    const stateDir = path.join(baseDir, "state");
    const workspaceDir = path.join(baseDir, "workspace-main");
    const sessionWorkspaceDir = path.join(stateDir, "sandboxes", "active");
    const activeFile = path.join(sessionWorkspaceDir, "report.txt");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(sessionWorkspaceDir, { recursive: true });
    await fs.writeFile(activeFile, "active-report");

    const access = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        agents: { entries: { main: { workspace: workspaceDir } } },
        tools: { fs: { workspaceOnly: true } },
      } as OpenClawConfig,
      agentId: "main",
      workspaceDir,
      sessionWorkspaceDir,
      mediaSources: [activeFile],
    });

    const loaded = await loadWebMediaRaw(
      activeFile,
      buildOutboundMediaLoadOptions({ mediaAccess: access }),
    );
    expect(loaded.buffer.toString()).toBe("active-report");
  });

  it("honors plugin-owned group tool policy with channel metadata", () => {
    const resolveToolPolicy = vi.fn(() => ({ deny: ["read"] }));
    channelPluginMocks.getLoadedChannelPlugin.mockReturnValue({
      groups: { resolveToolPolicy },
    });

    const result = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        tools: {
          allow: ["read"],
        },
      } as OpenClawConfig,
      sessionKey: "agent:main:slack:group:C123",
      groupChannel: "#incidents",
      groupSpace: "team-a",
      accountId: "workspace-1",
      requesterSenderId: "U123",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
    });

    expect(result.readFile).toBeUndefined();
    expect(resolveToolPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: "C123",
        groupChannel: "#incidents",
        groupSpace: "team-a",
        accountId: "workspace-1",
        senderId: "U123",
      }),
    );
  });

  it("keeps host reads enabled when sender group policy allows read", () => {
    const cfg: OpenClawConfig = {
      tools: {
        allow: ["read"],
      },
      channels: {
        requestchat: {
          groups: {
            ops: {
              toolsBySender: {
                "id:trusted-user": {
                  allow: ["read"],
                },
              },
            },
          },
        },
      },
    };

    const result = resolveAgentScopedOutboundMediaAccess({
      cfg,
      sessionKey: "agent:main:requestchat:group:ops",
      mediaSources: ["/Users/peter/Pictures/photo.png"],
      requesterSenderId: "trusted-user",
    });

    expect(result.readFile).toBeTypeOf("function");
    expect(result.localRoots).toContain("/Users/peter/Pictures");
  });

  it("enforces the caller byte cap before buffering host media", async () => {
    const workspaceDir = tempDirs.make("openclaw-media-cap-");
    const filePath = path.join(workspaceDir, "oversized.bin");
    await fs.writeFile(filePath, Buffer.alloc(2));
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        tools: {
          allow: ["read"],
        },
      } as OpenClawConfig,
      workspaceDir,
    });

    await expect(
      readOutboundMediaFile(result.readFile!, filePath, { maxBytes: 1 }),
    ).rejects.toThrow(/exceeds.*1 byte/i);
  });

  it.runIf(process.platform !== "win32")(
    "rejects owned host reads when an allowed ancestor symlink retargets before open",
    async () => {
      const base = tempDirs.make("openclaw-host-media-race-");
      const workspaceDir = path.join(base, "workspace");
      const insideDir = path.join(workspaceDir, "inside");
      const outsideDir = path.join(base, "outside");
      const aliasDir = path.join(workspaceDir, "slot");
      const filePath = path.join(aliasDir, "report.csv");
      await fs.mkdir(insideDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.writeFile(path.join(insideDir, "report.csv"), "inside");
      await fs.writeFile(path.join(outsideDir, "report.csv"), "outside-secret");
      await fs.symlink(insideDir, aliasDir);
      const result = resolveAgentScopedOutboundMediaAccess({
        cfg: { tools: { allow: ["read"] } } as OpenClawConfig,
        workspaceDir,
        mediaSources: [filePath],
      });
      __setFsSafeTestHooksForTest({
        afterPreOpenLstat: async (openedPath) => {
          if (openedPath !== filePath) {
            return;
          }
          await fs.rm(aliasDir);
          await fs.symlink(outsideDir, aliasDir);
        },
      });

      await expect(
        readOutboundMediaFile(result.readFile!, filePath, { maxBytes: 1024 }),
      ).rejects.toMatchObject({ code: "path-mismatch" });
    },
  );

  it("keeps host reads enabled for DM sender when no group context exists", () => {
    const result = resolveAgentScopedOutboundMediaAccess({
      cfg: {
        tools: {
          allow: ["read"],
        },
        channels: {
          requestchat: {
            groups: {
              ops: {
                toolsBySender: {
                  "id:dm-sender": {
                    deny: ["read"],
                  },
                },
              },
            },
          },
        },
      } as OpenClawConfig,
      messageProvider: "requestchat",
      requesterSenderId: "dm-sender",
    });

    expect(result.readFile).toBeTypeOf("function");
  });
});
