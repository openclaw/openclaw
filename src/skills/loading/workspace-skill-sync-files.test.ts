import { chmodSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256File } from "@openclaw/fs-safe/durability";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { prepareSkillBundle } from "../library/bundle.js";
import { runSkillsSyncFilesystem } from "./workspace-skill-sync-files.js";

vi.mock("@openclaw/fs-safe/durability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/durability")>()),
  sha256File: vi.fn(),
}));
const temporary = useAutoCleanupTempDirTracker(afterEach);

it("hashes one file at a time and leaves no hash running after a failure", async () => {
  const directory = temporary.make("skills-hash-settlement-");
  const source = path.join(directory, "source.txt");
  const prepared = await runSkillsSyncFilesystem(
    { operation: "prepare", directory: path.join(directory, "target") },
    () => {},
    () => {},
  );
  const destination = path.join(prepared.target.directory, "copy.txt");
  await fs.writeFile(source, "same");
  await fs.writeFile(destination, "same");
  const entered = createDeferred();
  const sourceHash = createDeferred<Awaited<ReturnType<typeof sha256File>>>();
  vi.mocked(sha256File).mockImplementationOnce(() => {
    entered.resolve();
    return sourceHash.promise;
  });
  const failure = new Error("source hash failed");
  const operation = runSkillsSyncFilesystem(
    { operation: "copy", target: prepared.target, source, destination, reconcile: true },
    () => {},
    () => {},
  ).catch((error: unknown) => error);
  await entered.promise;
  await nextEventLoopTurn();
  expect(sha256File).toHaveBeenCalledTimes(1);
  sourceHash.reject(failure);
  expect(await operation).toBe(failure);
  expect(sha256File).toHaveBeenCalledTimes(1);
});

it.each(["permission", "mismatch", "authority"])(
  "settles helper staging while preserving the owning refusal (%s)",
  async (failure, context) => {
    if (failure === "permission" && (process.platform === "win32" || process.getuid?.() === 0)) {
      context.skip("Directory mode denial requires a non-root POSIX process.");
      return;
    }
    const directory = temporary.make("skills-generation-refusal-");
    const prepared = await runSkillsSyncFilesystem(
      { operation: "prepare", directory },
      () => {},
      () => {},
    );
    const files = [
      {
        path: "SKILL.md",
        content: "---\nname: demo\ndescription: Qualified helper\n---\n",
        encoding: "utf8" as const,
      },
      { path: "helper.mjs", content: "qualified", encoding: "utf8" as const },
    ];
    const revision = prepareSkillBundle(files).revision;
    const destination = path.join(directory, "generation");
    const refused = Object.assign(new Error("Generation authority refused"), { code: "ENOSPC" });
    let guarded = false;
    const operation = runSkillsSyncFilesystem(
      {
        operation: "generation",
        target: prepared.target,
        destination,
        files,
        revision: failure === "mismatch" ? "0".repeat(64) : revision,
      },
      () => {
        if (guarded || failure === "mismatch") {
          return;
        }
        const staging = readdirSync(directory).find((name) => name.startsWith(".skill-stage-"));
        if (staging) {
          guarded = true;
          if (failure === "authority") {
            throw refused;
          }
          chmodSync(path.join(directory, staging), 0o555);
        }
      },
      () => {},
    );
    if (failure === "authority") {
      await expect(operation).rejects.toBe(refused);
    } else {
      await expect(operation).resolves.toEqual({
        generation: {
          ok: false,
          error: failure === "permission" ? "write-failed" : "content-mismatch",
        },
      });
    }
    expect(
      (await fs.readdir(directory)).filter((name) => name.startsWith(".skill-stage-")),
    ).toEqual([]);
    await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      runSkillsSyncFilesystem(
        { operation: "generation", target: prepared.target, destination, files, revision },
        () => {},
        () => {},
      ),
    ).resolves.toEqual({ generation: { ok: true, value: undefined } });
    expect(await fs.readFile(path.join(destination, "helper.mjs"), "utf8")).toBe("qualified");
  },
);
