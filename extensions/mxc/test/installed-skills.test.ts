import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { expect, it, vi } from "vitest";
import { createMxcInstalledSkillAttestation } from "../src/installed-skills.js";

it("binds the synchronized source and rechecks the actual command grants", async () => {
  using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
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
  const sourceRootStat = await fs.stat(source, { bigint: true });
  const sourceHelper = path.join(source, "helper.bin");
  const copyHelper = path.join(copy, "helper.bin");
  await fs.writeFile(sourceHelper, "original bytes");
  await fs.copyFile(sourceHelper, copyHelper);
  const candidate = {
    sourceFile,
    sourceRoot: {
      realPath: await fs.realpath(source),
      dev: sourceRootStat.dev.toString(),
      ino: sourceRootStat.ino.toString(),
    },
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
  expect(installation).not.toBeNull();
  expect(warning).not.toHaveBeenCalled();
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
  await expect(check([workspace], [source])).rejects.toThrow("remove writable grants");
  await expect(check([source], [])).rejects.toThrow("Use a read-only workspace");
  const writableAlias = path.join(temp.dir, "writable-source");
  await fs.symlink(source, writableAlias, process.platform === "win32" ? "junction" : "dir");
  await expect(check([workspace], [writableAlias])).rejects.toThrow("remove writable grants");
  await fs.writeFile(copyHelper, "modified bytes");
  await expect(check([workspace], [])).rejects.toThrow("installation changed");
  expect(await binding.attest(candidate)).toBeNull();
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      '[mxc] Withholding installed skill "fixture". MXC protected skill installation changed.',
    ),
  );
  expect(warning.mock.calls[0]?.[0]).toContain(
    "move the generated skills directory out of the sandbox workspace",
  );
  await fs.copyFile(sourceHelper, copyHelper);
  await expect(check([workspace], [])).resolves.toBeUndefined();
  await fs.rename(materializedFile, path.join(copy, "previous.md"));
  await fs.writeFile(materializedFile, "replacement");
  await expect(check([workspace], [])).rejects.toThrow("installation changed");
  await fs.unlink(sourceFile);
  await expect(check([workspace], [])).rejects.toMatchObject({
    message:
      "MXC protected skill installation changed. When the sandbox is idle, restore the trusted source if needed and move the generated skills directory out of the sandbox workspace. Start a new turn to synchronize skills again.",
    cause: { code: "ENOENT" },
  });
});
