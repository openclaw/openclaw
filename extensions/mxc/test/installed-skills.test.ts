import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { expect, it } from "vitest";
import { createMxcInstalledSkillAttestation } from "../src/installed-skills.js";

it("binds the synchronized source and rechecks the actual command grants", async () => {
  await using temp = await tempWorkspace({ rootDir: tmpdir(), prefix: "mxc-skill-attestation-" });
  const workspace = path.join(temp.dir, "sandbox");
  const agent = path.join(temp.dir, "agent");
  const source = path.join(temp.dir, "managed", "fixture");
  const copy = path.join(workspace, "skills", "fixture");
  await Promise.all([source, copy, agent].map((dir) => fs.mkdir(dir, { recursive: true })));
  const sourceFile = path.join(source, "SKILL.md");
  const materializedFile = path.join(copy, "SKILL.md");
  await fs.writeFile(sourceFile, "fixture");
  await fs.copyFile(sourceFile, materializedFile);
  const candidate = {
    sourceFile,
    materializedFile,
    synchronizedSourceFile: await fs.realpath(sourceFile),
  };

  expect(
    await createMxcInstalledSkillAttestation(workspace, agent, false, []).attest(candidate),
  ).toBeNull();
  expect(
    await createMxcInstalledSkillAttestation(workspace, agent, true, [source]).attest(candidate),
  ).toBeNull();
  const binding = createMxcInstalledSkillAttestation(workspace, agent, true, []);
  expect(
    await binding.attest({ ...candidate, synchronizedSourceFile: materializedFile }),
  ).toBeNull();
  const installation = await binding.attest(candidate);
  expect(installation?.containerRoot).toBe(await fs.realpath(copy));
  const command = { argv: [], env: {}, stdinMode: "pipe-closed" as const, finalizeToken: {} };
  await expect(installation!.assertCommand(command)).rejects.toThrow(
    "no matching filesystem policy",
  );
  function check(readonlyPaths: string[], readwritePaths: string[]) {
    const spec = { ...command, finalizeToken: {} };
    binding.recordCommandPolicy(spec.finalizeToken, { readonlyPaths, readwritePaths });
    return installation!.assertCommand(spec);
  }
  await expect(check([workspace], [])).resolves.toBeUndefined();
  await expect(check([workspace], [source])).rejects.toThrow("installation changed");
  await expect(check([source], [])).rejects.toThrow("installation changed");
  await fs.rename(materializedFile, path.join(copy, "previous.md"));
  await fs.writeFile(materializedFile, "replacement");
  await expect(check([workspace], [])).rejects.toThrow("installation changed");
});
