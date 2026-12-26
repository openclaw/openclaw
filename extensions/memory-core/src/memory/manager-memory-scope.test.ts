import fs from "node:fs/promises";
import path from "node:path";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import { createMemoryScopeMatcher } from "./manager-memory-scope.js";

const images = { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 };

it("keeps only indexed notes that indexing would still pick up", async () => {
  const state = await createOpenClawTestState({ label: "memory-scope" });
  try {
    for (const file of ["MEMORY.md", "memory/day.md", "notes/one.md", "USER.md/inside.md"]) {
      const target = path.join(state.workspaceDir, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "note");
    }
    await fs.writeFile(path.join(state.workspaceDir, "notes/photo.png"), "png");
    const scope = (extraPaths: string[]) =>
      createMemoryScopeMatcher({
        workspaceDir: state.workspaceDir,
        settings: { extraPaths, multimodal: images },
      });

    const defaults = await scope([]);
    expect(defaults("MEMORY.md")).toBe(true);
    expect(defaults("memory/day.md")).toBe(true);
    expect(defaults("notes/one.md")).toBe(false);
    expect(defaults("USER.md/inside.md")).toBe(false);

    const withNotes = await scope(["notes"]);
    expect(withNotes("notes/one.md")).toBe(true);
    expect(withNotes("notes/photo.png", 512)).toBe(true);
    expect(withNotes("notes/photo.png", 2048)).toBe(false);
  } finally {
    await state.cleanup();
  }
});

const scanError = (message: string) =>
  Object.assign(new Error(message), { name: "MemorySourceScanError", code: "EACCES" });

it("keeps indexed notes in scope when one configured folder cannot be listed", async () => {
  const workspaceDir = path.resolve("memory-scope-workspace");
  const listFiles = vi.fn(async (_workspace: string, extraPaths?: unknown[]) => {
    if (extraPaths?.includes("locked")) {
      throw scanError("permission denied");
    }
    return [
      path.join(workspaceDir, "memory/day.md"),
      ...(extraPaths?.includes("notes") ? [path.join(workspaceDir, "notes/one.md")] : []),
    ];
  });
  const scope = (extraPaths: string[]) =>
    createMemoryScopeMatcher({
      workspaceDir,
      settings: { extraPaths, multimodal: images },
      files: { listFiles },
    });

  const inScope = await scope(["notes", "locked"]);
  expect(inScope("memory/day.md")).toBe(true);
  expect(inScope("notes/one.md")).toBe(true);
  expect(inScope("removed/one.md")).toBe(false);

  const original = scanError("permission denied");
  listFiles.mockRejectedValueOnce(original).mockRejectedValue(scanError("memory dir unreadable"));
  await expect(scope(["notes"])).rejects.toBe(original);

  listFiles.mockReset().mockRejectedValue(new Error("workspace listing timed out"));
  await expect(scope(["notes", "locked"])).rejects.toThrow("workspace listing timed out");
  expect(listFiles).toHaveBeenCalledTimes(1);

  const search = new AbortController();
  listFiles.mockReset().mockImplementation(async () => {
    search.abort();
    throw scanError("permission denied");
  });
  await expect(
    createMemoryScopeMatcher({
      workspaceDir,
      settings: { extraPaths: ["notes", "locked"], multimodal: images },
      files: { listFiles },
      signal: search.signal,
    }),
  ).rejects.toThrow(/abort/i);
  expect(listFiles).toHaveBeenCalledTimes(1);
});

it("keeps readable folders in scope when one folder's listing stalls", async () => {
  vi.useFakeTimers();
  try {
    const workspaceDir = path.resolve("memory-scope-workspace");
    const listFiles = vi.fn((_workspace: string, extraPaths?: unknown[]) => {
      if (extraPaths?.includes("stalled")) {
        return new Promise<string[]>(() => {});
      }
      return Promise.resolve([
        path.join(workspaceDir, "memory/day.md"),
        ...(extraPaths?.includes("notes") ? [path.join(workspaceDir, "notes/one.md")] : []),
      ]);
    });
    const pending = createMemoryScopeMatcher({
      workspaceDir,
      settings: { extraPaths: ["notes", "stalled"], multimodal: images },
      files: { listFiles },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    const inScope = await pending;
    expect(inScope("memory/day.md")).toBe(true);
    expect(inScope("notes/one.md")).toBe(true);
    expect(inScope("stalled/one.md")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects with a scope discovery timeout when the workspace listing stalls", async () => {
  vi.useFakeTimers();
  try {
    const workspaceDir = path.resolve("memory-scope-workspace");
    const listFiles = vi.fn(() => new Promise<string[]>(() => {}));
    const pending = expect(
      createMemoryScopeMatcher({
        workspaceDir,
        settings: { extraPaths: ["notes", "stalled"], multimodal: images },
        files: { listFiles },
      }),
    ).rejects.toMatchObject({ name: "MemoryScopeDiscoveryTimeoutError" });
    for (let turn = 0; turn < 4; turn++) {
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await pending;
  } finally {
    vi.useRealTimers();
  }
});
