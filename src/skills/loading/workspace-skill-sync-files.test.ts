import fs from "node:fs/promises";
import path from "node:path";
import { sha256File } from "@openclaw/fs-safe/durability";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { runSkillsSyncFilesystem } from "./workspace-skill-sync-files.js";

vi.mock("@openclaw/fs-safe/durability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/durability")>()),
  sha256File: vi.fn(),
}));
const temporary = useAutoCleanupTempDirTracker(afterEach);

it("joins a pending sibling file before reporting a failed copy", async ({ signal }) => {
  const directory = temporary.make("skills-copy-settlement-");
  const source = path.join(directory, "source");
  await fs.mkdir(source);
  const files = ["a.txt", "b.txt"].map((name) => path.join(source, name));
  await Promise.all(files.map((file) => fs.writeFile(file, "content")));
  const prepared = await runSkillsSyncFilesystem(
    { operation: "prepare", directory: path.join(directory, "target") },
    () => {},
    () => {},
  );
  const destination = path.join(prepared!.target.directory, "skill");
  const entered = createDeferred<string>();
  const release = createDeferred();
  const failure = new Error("source open failed");
  const open = fs.open;
  let failed = false;
  const spy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    if (typeof file === "string" && files.includes(file)) {
      if (!failed) {
        failed = true;
        throw failure;
      }
      entered.resolve(path.basename(file));
      await release.promise;
    }
    return open(file, flags, mode);
  });
  let settled = false;
  const operation = runSkillsSyncFilesystem(
    { operation: "copy", target: prepared!.target, source, destination, reconcile: false },
    () => {},
    () => {},
  )
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  try {
    const sibling = await withinTest(
      awaitGateBeforeSettlement(entered.promise, operation, "Copy did not overlap sibling files"),
      signal,
    );
    await nextEventLoopTurn();
    expect(settled).toBe(false);
    release.resolve();
    expect(await operation).toBe(failure);
    expect(await fs.readFile(path.join(destination, sibling), "utf8")).toBe("content");
  } finally {
    release.resolve();
    await operation;
    spy.mockRestore();
  }
});

it("does not recreate a copy parent that disappeared after preparation", async () => {
  const directory = temporary.make("skills-missing-parent-");
  const source = path.join(directory, "asset.txt");
  const parent = path.join(directory, "target", "skill");
  await fs.writeFile(source, "content");
  await fs.mkdir(parent, { recursive: true });
  const prepared = await runSkillsSyncFilesystem(
    { operation: "prepare", directory: path.dirname(parent) },
    () => {},
    () => {},
  );
  await fs.rmdir(parent);
  await expect(
    runSkillsSyncFilesystem(
      {
        operation: "copy",
        target: prepared!.target,
        source,
        destination: path.join(parent, "asset.txt"),
        reconcile: false,
      },
      () => {},
      () => {},
    ),
  ).rejects.toThrow();
  await expect(fs.stat(parent)).rejects.toMatchObject({ code: "ENOENT" });
});

it("joins the sibling hash before a failed filesystem unit releases native custody", async () => {
  const directory = temporary.make("skills-hash-settlement-");
  const source = path.join(directory, "source.txt");
  const prepared = await runSkillsSyncFilesystem(
    { operation: "prepare", directory: path.join(directory, "target") },
    () => {},
    () => {},
  );
  const destination = path.join(prepared!.target.directory, "copy.txt");
  await fs.writeFile(source, "same");
  await fs.writeFile(destination, "same");
  const failure = new Error("source hash failed");
  const entered = createDeferred();
  const sibling = createDeferred<Awaited<ReturnType<typeof sha256File>>>();
  vi.mocked(sha256File)
    .mockRejectedValueOnce(failure)
    .mockImplementationOnce(() => {
      entered.resolve();
      return sibling.promise;
    });
  let settled = false;
  const operation = runSkillsSyncFilesystem(
    { operation: "copy", target: prepared!.target, source, destination, reconcile: true },
    () => {},
    () => {},
  )
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  try {
    await entered.promise;
    await nextEventLoopTurn();
    expect(settled).toBe(false);
  } finally {
    sibling.resolve({ bytes: 4, digest: "same" });
    expect(await operation).toBe(failure);
  }
});
