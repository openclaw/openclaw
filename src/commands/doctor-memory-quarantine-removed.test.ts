import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import {
  createCorePluginStateKeyedStore,
  resetPluginStateStoreForTests,
} from "../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { noteRemovedMemoryQuarantine } from "./doctor-memory-quarantine-removed.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetPluginStateStoreForTests();
});

const oldTrustRows = () =>
  createCorePluginStateKeyedStore<{ originClass: string; fileHash: string; observedAt: number }>({
    ownerId: "core:memory-artifact-provenance",
    namespace: "workspace-files",
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
  });

async function doctorOutput(): Promise<string> {
  vi.stubEnv("OPENCLAW_SUPPRESS_NOTES", undefined);
  let text = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    text += String(chunk);
    return true;
  });
  await noteRemovedMemoryQuarantine();
  write.mockRestore();
  return stripVTControlCharacters(text)
    .replace(/[│◇─╮╯├\s]+/gu, " ")
    .trim();
}

it("reports historical quarantine records and that the quarantine was removed, leaving old rows", () =>
  withStateDirEnv("openclaw-doctor-memory-quarantine-", async () => {
    expect(await doctorOutput()).toBe("");

    await oldTrustRows().register("workspace-a:MEMORY.md", {
      originClass: "untrusted",
      fileHash: "a".repeat(64),
      observedAt: 1,
    });
    await oldTrustRows().register("workspace-a:USER.md", {
      originClass: "untrusted",
      fileHash: "a".repeat(64),
      observedAt: 1,
    });
    await oldTrustRows().register("workspace-b:MEMORY.md", {
      originClass: "agent",
      fileHash: "b".repeat(64),
      observedAt: 2,
    });

    expect(await doctorOutput()).toContain(
      "Workspace memory files are no longer automatically quarantined. Retained write history remains available to memory forget.",
    );
    expect(await oldTrustRows().entries()).toHaveLength(3);
  }));
