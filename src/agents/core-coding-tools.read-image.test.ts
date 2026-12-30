import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { encodePngRgba } from "../media/png-encode.js";
import { finalizeAgentToolAvailability } from "./agent-tool-availability.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import { createImageTool } from "./tools/image-tool.js";
import { git, initializeGitFixture } from "./worktrees/git-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const png = encodePngRgba(Buffer.from([255, 0, 0, 255]), 1, 1);

function imageTools(root: string, sandboxed = false) {
  const bridge = sandboxed ? createHostSandboxFsBridge(root) : undefined;
  const tools = createCoreCodingTools({
    codingRoot: root,
    containmentRoot: root,
    includeBaseCodingTools: true,
    shellTools: "disabled",
    readOnly: true,
    applyPatchEnabled: false,
    applyPatchWorkspaceOnly: true,
    workspaceOnly: true,
    modelHasVision: false,
    execDefaults: {},
    processDefaults: {},
    sandbox: bridge
      ? createSandboxTestContext({
          overrides: { workspaceDir: root, containerWorkdir: "/workspace", fsBridge: bridge },
        })
      : undefined,
  });
  const read = tools.find((tool) => tool.name === "read");
  assert.isDefined(read);
  const viewer = createImageTool({
    agentDir: root,
    workspaceDir: root,
    modelHasVision: false,
    config: { agents: { defaults: { imageModel: { primary: "openai/gpt-4o" } } } },
    sandbox: bridge ? { root, bridge } : undefined,
  });
  assert.isNotNull(viewer);
  const notice = async (file: string) => {
    const result = await read.execute("read-image", { path: file });
    expect(result.content.some((part) => part.type === "image")).toBe(false);
    const text = getTextContent(result);
    expect(text).toContain("does not support images");
    return text;
  };
  return { tools, withViewer: [...tools, viewer], notice };
}

it.each([false, true])(
  "offers the callable viewer on a shared path (sandbox %s)",
  async (sandboxed) => {
    const root = tempDirs.make("openclaw-read-image-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { tools, withViewer, notice } = imageTools(root, sandboxed);
    const file = sandboxed ? "/workspace/pixel.png" : "pixel.png";
    finalizeAgentToolAvailability(tools);
    expect(await notice(file)).not.toContain("view_image");
    finalizeAgentToolAvailability(withViewer);
    const expectedPath = sandboxed ? "/workspace/pixel.png" : "./pixel.png";
    expect(await notice(file)).toContain(
      `view_image with ${JSON.stringify({ path: expectedPath })}`,
    );
    const aliases = ["@pixel.png", " pixel.png"];
    if (process.platform !== "win32") {
      aliases.push("MEDIA:pixel.png", "pixel.png ");
    }
    for (const alias of aliases) {
      await fs.writeFile(
        path.join(root, alias),
        encodePngRgba(Buffer.from([0, 255, 0, 255]), 1, 1),
      );
      expect(await notice(alias)).not.toContain("view_image");
    }
    finalizeAgentToolAvailability(withViewer, { toolExecutionAllow: ["read"] });
    expect(await notice(file)).not.toContain("view_image");
  },
);

it.runIf(process.platform === "win32")(
  "suggests the workspace file after Windows drive conversion",
  async () => {
    const root = tempDirs.make("openclaw-read-mount-image-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { withViewer, notice } = imageTools(root);
    finalizeAgentToolAvailability(withViewer);
    const mounted =
      "/mnt/" + root.charAt(0).toLowerCase() + root.slice(2).replaceAll("\\", "/") + "/pixel.png";
    expect(await notice(mounted)).toContain('view_image with {"path":"./pixel.png"}');
  },
);

it("does not recommend the workspace viewer for a read from a sibling worktree", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-read-worktree-image-"));
  const root = await initializeGitFixture(fixture, "repo", "seed.txt", "fixture\n");
  const sibling = path.join(fixture, "sibling");
  await git(root, "worktree", "add", "--quiet", "--detach", sibling);
  const file = path.join(sibling, "pixel.png");
  await fs.writeFile(file, png);
  const { withViewer, notice } = imageTools(root);
  finalizeAgentToolAvailability(withViewer);
  expect(await notice(file)).not.toContain("view_image");
});
