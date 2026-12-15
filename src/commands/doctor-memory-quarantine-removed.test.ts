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
  createCorePluginStateKeyedStore<{ originClass: string }>({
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
  // Drop the note frame so the wrapped sentence reads as one line.
  return stripVTControlCharacters(text)
    .replace(/[│◇─╮╯├\s]+/gu, " ")
    .trim();
}

it("tells users that previously quarantined memory files load normally, leaving old rows", () =>
  withStateDirEnv("openclaw-doctor-memory-quarantine-", async () => {
    expect(await doctorOutput()).toBe("");

    await oldTrustRows().register("workspace-a:MEMORY.md", { originClass: "untrusted" });
    await oldTrustRows().register("workspace-a:USER.md", { originClass: "untrusted" });
    await oldTrustRows().register("workspace-b:MEMORY.md", { originClass: "agent" });

    expect(await doctorOutput()).toContain(
      "2 memory files were previously quarantined; quarantine was removed and they load normally now.",
    );
    expect(await oldTrustRows().entries()).toHaveLength(3);
  }));
