import fs from "node:fs/promises";
import path from "node:path";
import { sha256File } from "@openclaw/fs-safe/durability";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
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
