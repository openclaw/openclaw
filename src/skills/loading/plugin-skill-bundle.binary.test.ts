import { expect, it } from "vitest";
import { pluginSkillFileFromBytes } from "./plugin-skill-bundle.js";

it("keeps ordinary binary previews content-free and permits an explicit complete policy-source read", () => {
  const bytes = Uint8Array.from([0, 1, 255, 24]);
  expect(pluginSkillFileFromBytes("image.png", bytes)).toEqual({
    path: "image.png",
    sizeBytes: 4,
    status: "binary",
  });
  expect(pluginSkillFileFromBytes("image.png", bytes, true)).toEqual({
    path: "image.png",
    sizeBytes: 4,
    status: "binary",
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
  });
  expect(pluginSkillFileFromBytes("SKILL.md", Buffer.from("# Skill"), true)).toEqual({
    path: "SKILL.md",
    sizeBytes: 7,
    status: "ready",
    content: "# Skill",
  });
});
