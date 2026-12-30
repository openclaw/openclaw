import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { finalizeAgentToolAvailability } from "./agent-tool-availability.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("points a text-only reader to view_image on the same path only while callable", async () => {
  const root = tempDirs.make("openclaw-read-image-");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  );
  await fs.writeFile(path.join(root, "pixel.png"), png);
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
  });
  const read = tools.find((tool) => tool.name === "read");
  assert.isDefined(read);
  const notice = async () => {
    const result = await read.execute("read-image", { path: "pixel.png" });
    expect(result.content.some((part) => part.type === "image")).toBe(false);
    const text = getTextContent(result);
    expect(text).toContain("does not support images");
    return text;
  };

  finalizeAgentToolAvailability(tools);
  expect(await notice()).not.toContain("view_image");
  const withViewer = [...tools, { ...read, name: "view_image" }];
  finalizeAgentToolAvailability(withViewer);
  expect(await notice()).toContain("view_image on the same path");
  finalizeAgentToolAvailability(withViewer, { toolExecutionAllow: ["read"] });
  expect(await notice()).not.toContain("view_image");
});
