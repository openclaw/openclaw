import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  declareAgentWorkspaceAccess,
  registerAgentWorkspaceAccess,
  type AgentWorkspaceAccess,
} from "../agents/workspace-access.js";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { createReplyMediaPathNormalizer } from "../auto-reply/reply/reply-media-paths.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GroupToolPolicyBySenderConfig } from "../config/types.tools.js";
import { createDeferredCore } from "../shared/deferred.js";
import { buildOutboundMediaLoadOptions } from "./load-options.js";
import {
  resolveAgentScopedHostOutboundMediaAccess,
  resolveAgentScopedOutboundMediaAccess as resolveMediaAccess,
} from "./read-capability.js";
import { saveMediaBuffer } from "./store.js";
import { loadWebMediaRaw } from "./web-media.js";

vi.mock("../agents/sandbox/context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/sandbox/context.js")>()),
  ensureSandboxWorkspaceForSession: vi.fn(async () => undefined),
}));
vi.mock("../channels/plugins/index.js", () => ({
  getChannelPlugin: () => undefined,
  getLoadedChannelPlugin: () => undefined,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const harnessBytes = Buffer.from("Harness output");
let f: Awaited<ReturnType<typeof workspaceFixture>>;

async function workspaceFixture() {
  const root = await fs.realpath(tempDirs.make("outbound-workspace-"));
  const workspace = path.join(root, "gateway-workspace");
  const output = path.join(workspace, "output");
  const file = path.join(output, "report.txt");
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(file, "stale Gateway copy");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "gateway-state"));
  const cfg = { agents: { entries: { writer: { workspace } } } };
  const reader = vi.fn<NonNullable<AgentWorkspaceAccess["outboundMedia"]>["readFile"]>(
    async (_file, maxBytes) => {
      if (harnessBytes.length > maxBytes) {
        throw new Error("Remote media exceeds maxBytes");
      }
      return Buffer.from(harnessBytes);
    },
  );
  const host: AgentWorkspaceAccess = {
    bridge: {
      readFile: vi
        .fn<AgentWorkspaceAccess["bridge"]["readFile"]>()
        .mockRejectedValue(new Error("Owner documents only")),
      stat: vi.fn(async () => null),
      writeFile: vi.fn(async () => {}),
    },
    outboundMedia: { localRoots: [output], readFile: reader },
  };
  const resolve = (overrides: Partial<Parameters<typeof resolveMediaAccess>[0]> = {}) =>
    resolveMediaAccess({ cfg, agentId: "writer", ...overrides });
  const load = (source = file, access = resolve(), maxBytes?: number) =>
    loadWebMediaRaw(source, buildOutboundMediaLoadOptions({ mediaAccess: access, maxBytes }));
  return {
    root,
    workspace,
    output,
    file,
    cfg,
    host,
    reader,
    resolve,
    load,
    normalizer: () =>
      createReplyMediaPathNormalizer({ cfg, agentId: "writer", workspaceDir: workspace }),
    bind: (access = host) => {
      const release = registerAgentWorkspaceAccess(workspace, access);
      onTestFinished(release);
      return release;
    },
  };
}
beforeEach(async () => {
  f = await workspaceFixture();
});
afterEach(() => {
  vi.unstubAllEnvs();
  expect(f.host.bridge.readFile).not.toHaveBeenCalled();
});

describe("registered workspace outbound media", () => {
  it.each([
    {
      name: "no explicit session grant",
      configured: false,
      workspaceOnly: undefined,
      denied: false,
      allowed: false,
    },
    {
      name: "session full access",
      configured: true,
      workspaceOnly: false,
      denied: false,
      allowed: true,
    },
    {
      name: "session workspace-only",
      configured: false,
      workspaceOnly: true,
      denied: false,
      allowed: false,
    },
    {
      name: "configured workspace-only",
      configured: true,
      workspaceOnly: undefined,
      denied: false,
      allowed: false,
    },
    {
      name: "denied sender",
      configured: false,
      workspaceOnly: false,
      denied: true,
      allowed: false,
    },
  ])(
    "honors $name for host attachments beside a registered workspace",
    async ({ configured, workspaceOnly, denied, allowed }) => {
      const generated = path.join(path.dirname(f.workspace), "generated", "report.txt");
      await fs.mkdir(path.dirname(generated));
      await fs.writeFile(generated, "local generated output");
      f.bind();
      const access = resolveAgentScopedHostOutboundMediaAccess({
        cfg: {
          ...f.cfg,
          tools: {
            fs: { workspaceOnly: configured },
            ...(denied ? { toolsBySender: { "id:blocked": { deny: ["read"] } } } : {}),
          },
        },
        agentId: "writer",
        mediaSources: [generated],
        sessionFsPolicy: {
          workspaceOnly,
          readOnlyRoots: denied ? [path.dirname(generated)] : undefined,
        },
        messageProvider: "requestchat",
        requesterSenderId: "blocked",
      });
      if (allowed) {
        expect((await f.load(generated, access)).buffer.toString()).toBe("local generated output");
        const opened = await access.openFile!(generated, { maxBytes: 1024 });
        expect(opened).toBeDefined();
        try {
          expect(await opened!.handle.readFile("utf8")).toBe("local generated output");
        } finally {
          await opened?.handle.close();
        }
      } else {
        await expect(f.load(generated, access)).rejects.toMatchObject({ code: "path-not-allowed" });
        await expect(access.openFile!(generated, { maxBytes: 1024 })).rejects.toMatchObject({
          code: "path-not-allowed",
        });
      }
      expect(f.reader).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "global read deny", global: true, policy: { deny: ["read"] }, allowed: false },
    { name: "global wildcard deny", global: true, policy: { deny: ["*"] }, allowed: false },
    { name: "agent read deny", global: false, policy: { deny: ["read"] }, allowed: false },
    { name: "agent wildcard deny", global: false, policy: { deny: ["*"] }, allowed: false },
    {
      name: "global restrictive allow",
      global: true,
      policy: { allow: ["message"] },
      allowed: false,
    },
    {
      name: "agent restrictive allow",
      global: false,
      policy: { allow: ["message"] },
      allowed: false,
    },
    {
      name: "allowed workspace-only read",
      global: true,
      policy: { allow: ["read"], fs: { workspaceOnly: true } },
      allowed: true,
    },
    {
      name: "messaging profile",
      global: true,
      policy: { profile: "messaging" as const },
      allowed: true,
    },
  ])("applies $name before staging reply workspace bytes", async ({ global, policy, allowed }) => {
    const cfg: OpenClawConfig = {
      tools: global ? policy : undefined,
      agents: {
        entries: { writer: { workspace: f.workspace, tools: global ? undefined : policy } },
      },
    };
    const generated = await saveMediaBuffer(
      Buffer.from("generated output"),
      "text/plain",
      "outbound",
    );
    const normalize = createReplyMediaPathNormalizer({
      cfg,
      agentId: "writer",
      workspaceDir: f.workspace,
    });
    const parsed = parseReplyDirectives("MEDIA: output/report.txt");
    const result = await normalize(parsed);
    const staged = await fs.readdir(path.dirname(generated.path));
    if (allowed) {
      expect(await fs.readFile(result.mediaUrl!, "utf8")).toBe("stale Gateway copy");
      expect(staged).toHaveLength(2);
    } else {
      expect(result.mediaUrl).toBeUndefined();
      expect(result.mediaUrls).toBeUndefined();
      expect(staged).toEqual([path.basename(generated.path)]);
    }
    const managed = await normalize(parseReplyDirectives("MEDIA: " + generated.path));
    expect(await fs.readFile(managed.mediaUrl!, "utf8")).toBe("generated output");
  });

  it("stages remote bytes from snapshotted roots without exposing documents or stale mirrors", async () => {
    const alias = path.join(f.root, "remote-output");
    const roots = [f.output, alias];
    f.host.outboundMedia!.localRoots = roots;
    const normalize = f.normalizer();
    f.bind();
    roots.push(f.workspace);
    const result = await normalize({ mediaUrl: "output/report.txt" });
    expect(await fs.readFile(result.mediaUrl!, "utf8")).toBe("Harness output");
    expect(await fs.readFile(f.file, "utf8")).toBe("stale Gateway copy");
    expect(f.reader).toHaveBeenCalledWith(f.file, expect.any(Number));
    const fallback = vi.fn(async () => Buffer.from("wrong local bytes"));
    const access = f.resolve({
      agentId: "other",
      workspaceDir: f.workspace,
      localRoots: [f.root],
      mediaReadFile: fallback,
    });
    expect((await f.load(path.join(alias, "report.txt"), access)).buffer).toEqual(harnessBytes);
    expect(fallback).not.toHaveBeenCalled();
    const document = path.join(f.workspace, "AGENTS.md");
    await fs.writeFile(document, "stale document");
    await expect(f.load(document)).rejects.toMatchObject({ code: "path-not-allowed" });
  });

  it("preserves managed and HTTP attachments after remote shutdown", async () => {
    f.bind()();
    const attachment = Buffer.from("Gateway attachment");
    const saved = await saveMediaBuffer(attachment, "text/plain", "outbound");
    const url = "https://example.com/report.txt";
    expect(await f.normalizer()({ mediaUrls: [f.file, saved.path, url] })).toMatchObject({
      mediaUrls: [saved.path, url],
    });
    expect(await fs.readFile(saved.path, "utf8")).toBe("Gateway attachment");
    expect((await f.load(saved.path)).buffer.toString()).toBe("Gateway attachment");
  });

  it("preserves local delivery for a stopped document-only binding", async () => {
    f.bind({ bridge: f.host.bridge })();
    expect((await f.load()).buffer.toString()).toBe("stale Gateway copy");
  });

  it("bounds remote output before loading", async () => {
    f.bind();
    await expect(f.load(f.file, f.resolve(), 4)).rejects.toThrow("Remote media exceeds maxBytes");
  });

  it.each<{
    name: string;
    globalBySender: GroupToolPolicyBySenderConfig;
    agentBySender?: GroupToolPolicyBySenderConfig;
    allowed: boolean;
  }>([
    {
      name: "alias deny blocks",
      globalBySender: { "id:uuid-alias": { deny: ["read"] } },
      allowed: false,
    },
    {
      name: "alias allow permits",
      globalBySender: { "*": { deny: ["read"] } },
      agentBySender: { "id:uuid-alias": {} },
      allowed: true,
    },
  ])(
    "applies the requester's sender alias policy to reply media: $name",
    async ({ globalBySender, agentBySender, allowed }) => {
      const normalize = createReplyMediaPathNormalizer({
        cfg: {
          tools: { toolsBySender: globalBySender },
          agents: {
            entries: {
              writer: { workspace: f.workspace, tools: { toolsBySender: agentBySender } },
            },
          },
        },
        agentId: "writer",
        workspaceDir: f.workspace,
        requesterOrigin: {
          sessionKey: "agent:writer:main",
          messageProvider: "signal",
          senderId: "+15550001111",
          senderAliases: ["uuid-alias"],
        },
      });
      const result = await normalize(parseReplyDirectives("MEDIA: output/report.txt"));
      if (allowed) {
        expect(await fs.readFile(result.mediaUrl!, "utf8")).toBe("stale Gateway copy");
      } else {
        expect(result.mediaUrl).toBeUndefined();
      }
    },
  );

  it("denies remote output for a blocked sender", async () => {
    f.bind();
    const access = f.resolve({
      cfg: { ...f.cfg, tools: { toolsBySender: { "id:blocked": { deny: ["read"] } } } },
      messageProvider: "requestchat",
      requesterSenderId: "blocked",
    });
    await expect(f.load(f.file, access)).rejects.toMatchObject({ code: "path-not-allowed" });
    expect(f.reader).not.toHaveBeenCalled();
  });

  it("never rebinds a reader captured before start", async () => {
    declareAgentWorkspaceAccess(f.workspace);
    const retained = f.resolve();
    f.bind();
    await expect(retained.readFile!(f.file)).rejects.toThrow("stopped or not ready");
    expect(f.reader).not.toHaveBeenCalled();
  });

  it("rejects an in-flight read after rebinding", async () => {
    const pending = createDeferredCore<Buffer>();
    const release = f.bind();
    const retained = f.resolve();
    f.reader.mockReturnValueOnce(pending.promise);
    const rejected = expect(retained.readFile!(f.file)).rejects.toThrow("stopped or not ready");
    release();
    f.bind();
    pending.resolve(Buffer.from("late output"));
    await rejected;
    await expect(retained.readFile!(f.file)).rejects.toThrow("stopped or not ready");
    expect(f.reader).toHaveBeenCalledTimes(1);
    await expect(f.resolve().readFile!(f.file)).resolves.toEqual(harnessBytes);
  });

  it.each([false, true])(
    "isolates remote aliases from granted siblings (workspaceOnly=%s)",
    async (workspaceOnly) => {
      const generated = path.join(f.root, "generated", "report.txt");
      const alias = path.join(f.root, "alias", "report.txt");
      await fs.mkdir(path.dirname(generated));
      await fs.writeFile(generated, "local generated output");
      await fs.symlink(f.output, path.dirname(alias), "dir");
      const release = f.bind();
      const access = f.resolve({
        cfg: { ...f.cfg, tools: { fs: { workspaceOnly } } },
        localRoots: [f.root],
      });
      expect((await f.load(generated, access)).buffer.toString()).toBe("local generated output");
      expect((await f.load(f.file, access)).buffer.toString()).toBe("Harness output");
      await expect(f.load(alias, access)).rejects.toMatchObject({ code: "path-not-allowed" });
      release();
      expect((await f.load(generated, access)).buffer.toString()).toBe("local generated output");
      await expect(f.load(f.file, access)).rejects.toThrow("stopped or not ready");
    },
  );

  it.each(["overlapping", "session"] as const)("preserves the explicit %s reader", async (kind) => {
    f.bind();
    const session = path.join(f.root, "session-sandbox");
    const roots = kind === "overlapping" ? [f.workspace, "/workspace"] : [session];
    const bytes = Buffer.from("current sandbox output");
    const readFile = vi.fn(async () => bytes);
    const access = f.resolve({
      sessionWorkspaceDir: kind === "session" ? session : undefined,
      workspaceMediaAccess: {
        localRoots: roots,
        readFile,
        workspaceDir: kind === "overlapping" ? f.workspace : undefined,
      },
    });
    const relative = kind === "session" ? "report.txt" : "output/report.txt";
    for (const root of roots) {
      expect((await f.load(path.join(root, relative), access)).buffer.toString()).toBe(
        "current sandbox output",
      );
    }
    expect(f.reader).not.toHaveBeenCalled();
  });
});
