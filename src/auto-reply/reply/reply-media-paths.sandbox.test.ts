import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SandboxWorkspaceAccess } from "../../agents/sandbox/types.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createReplyMediaPathNormalizer } from "./reply-media-paths.js";

const sandboxMocks = vi.hoisted(() => ({
  workspace: undefined as
    | { workspaceDir: string; containerWorkdir: string; workspaceAccess: SandboxWorkspaceAccess }
    | undefined,
  afterResolve: undefined as ((resolved: string) => Promise<void>) | undefined,
}));

// mock-isolation: Runtime provisioning is external; path checks, readers and media publication stay real.
vi.mock("../../agents/sandbox/context.js", async () => ({
  ...(await vi.importActual<typeof import("../../agents/sandbox/context.js")>(
    "../../agents/sandbox/context.js",
  )),
  ensureSandboxWorkspaceForSession: async () => sandboxMocks.workspace ?? null,
}));
vi.mock("../../agents/sandbox-paths.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/sandbox-paths.js")>(
    "../../agents/sandbox-paths.js",
  );
  return {
    ...actual,
    resolveSandboxedMediaSource: async (
      params: Parameters<typeof actual.resolveSandboxedMediaSource>[0],
    ) => {
      const resolved = await actual.resolveSandboxedMediaSource(params);
      await sandboxMocks.afterResolve?.(resolved);
      return resolved;
    },
  };
});

let state: OpenClawTestState;
let workspaceDir: string;
let sandboxDir: string;
const allowed = '{"proof":"workspace"}\n';
const outside = '{"proof":"outside"}\n';

beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
  workspaceDir = state.path("agent-workspace");
  sandboxDir = state.statePath("sandboxes", "current");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(sandboxDir, { recursive: true });
  sandboxMocks.workspace = undefined;
  sandboxMocks.afterResolve = undefined;
});

afterEach(async () => {
  await drainGlobalSingletonLifecycleState();
  await state.cleanup();
});

function selectSandbox(mode: SandboxWorkspaceAccess): string {
  const root = mode === "rw" ? workspaceDir : sandboxDir;
  sandboxMocks.workspace = {
    workspaceDir: root,
    containerWorkdir: "/workspace",
    workspaceAccess: mode,
  };
  return root;
}

function normalizer(options: Partial<Parameters<typeof createReplyMediaPathNormalizer>[0]> = {}) {
  return createReplyMediaPathNormalizer({
    cfg: { agents: { defaults: { workspace: workspaceDir } } },
    agentId: "main",
    sessionKey: "agent:main:media-test",
    workspaceDir,
    messageProvider: "slack",
    ...options,
  });
}

async function write(directory: string, name: string, contents: string | Buffer): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, name);
  await fs.writeFile(file, contents);
  return file;
}

async function expectStaged(
  source: string,
  contents: string,
  options?: Parameters<typeof normalizer>[0],
) {
  const result = await normalizer(options)({ mediaUrls: [source] });
  expect(result.mediaUrl).toBeDefined();
  expect(await fs.readFile(result.mediaUrl!, "utf8")).toBe(contents);
}

it.each(["rw", "ro"] as const)("confines mounted workspace aliases (%s)", async (mode) => {
  selectSandbox(mode);
  const target = state.path("outside");
  await write(target, "report.json", outside);
  await write(path.join(workspaceDir, "reports"), "report.json", allowed);
  await fs.symlink(target, path.join(workspaceDir, "escape"), "dir");
  await fs.symlink(path.join(workspaceDir, "reports"), path.join(workspaceDir, "latest"), "dir");

  const result = await normalizer()({ mediaUrls: [path.join(workspaceDir, "escape/report.json")] });
  expect(result.mediaUrls).toBeUndefined();
  expect(result.text).toContain("Delivery failed");
  await expectStaged(path.join(workspaceDir, "latest/report.json"), allowed);
});

it.each(["rw", "ro", "none"] as const)(
  "keeps the source workspace through a post-check directory swap (%s)",
  async (mode) => {
    const root = selectSandbox(mode);
    for (const [name, target] of [
      ["outside", state.path("outside")],
      ["canvas", state.statePath("canvas")],
      ["inbound", state.statePath("media", "inbound")],
      ["outbound", state.statePath("media", "outbound")],
    ] as const) {
      await write(target, "report.json", outside);
      const slot = path.join(root, name);
      await write(slot, "report.json", allowed);
      sandboxMocks.afterResolve = async () => {
        sandboxMocks.afterResolve = undefined;
        await fs.rename(slot, `${slot}-saved`);
        await fs.symlink(target, slot, "dir");
      };
      const result = await normalizer()({ mediaUrls: [`/workspace/${name}/report.json`] });
      expect(result.mediaUrls, name).toBeUndefined();
      expect(result.text, name).toContain("Delivery failed");
    }
  },
);

it.each(["rw", "ro", "none"] as const)("preserves legitimate media (%s)", async (mode) => {
  const root = selectSandbox(mode);
  await write(root, "report.json", allowed);
  await expectStaged("/workspace/report.json", allowed);
  await expectStaged("report.json", allowed);
  const managed = await write(state.statePath("media", "outbound"), "report.json", allowed);
  await expectStaged(managed, allowed);
  const temp = await fs.mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "reply-media-"));
  try {
    await expectStaged(await write(temp, "report.json", allowed), allowed);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it("preserves workspace-only formats and denied readers", async () => {
  const root = selectSandbox("none");
  await write(root, "report.log", allowed);
  await expectStaged("/workspace/report.log", allowed, { workspaceOnly: true });
  const result = await normalizer({ cfg: { tools: { deny: ["read"] } } })({
    mediaUrls: ["/workspace/report.log"],
  });
  expect(result.mediaUrls).toBeUndefined();
});

it("confines streamed media at the native opener", async () => {
  const root = selectSandbox("none");
  const bytes = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const target = state.statePath("canvas");
  await write(target, "voice.mp3", bytes);
  const slot = path.join(root, "audio");
  await write(slot, "voice.mp3", bytes);
  const options = { localMediaMaxBytes: 1024 * 1024 };
  const valid = await normalizer(options)({ mediaUrls: ["/workspace/audio/voice.mp3"] });
  expect(await fs.readFile(valid.mediaUrl!)).toEqual(bytes);
  sandboxMocks.afterResolve = async () => {
    sandboxMocks.afterResolve = undefined;
    await fs.rename(slot, `${slot}-saved`);
    await fs.symlink(target, slot, "dir");
  };
  const denied = await normalizer(options)({ mediaUrls: ["/workspace/audio/voice.mp3"] });
  expect(denied.mediaUrls).toBeUndefined();
});

it("preserves unsandboxed external-channel host reads", async () => {
  await expectStaged(await write(state.path("outside"), "report.json", outside), outside);
});
