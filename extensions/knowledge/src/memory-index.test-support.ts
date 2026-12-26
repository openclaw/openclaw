import { writeFile } from "node:fs/promises";
import path from "node:path";
import { registerMemoryIndexHook } from "./memory-index-hook.js";
import { parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import { afterTest, apiFor, createVault, plainAccess } from "./test-support.js";

export async function memoryIndexFixture(tempDirs: { make(prefix: string): string }) {
  const base = tempDirs.make("knowledge-index-");
  const { config, root } = await createVault(base);
  const api = apiFor(base, config);
  const stores = new Stores(api, parsePolicy(api.pluginConfig), () => {});
  afterTest(() => stores.stop());
  const opened = await stores.open(() => plainAccess(), { provision: false });
  if (opened.kind !== "ready") {
    throw new Error(opened.message);
  }
  const { access, runtime } = opened;
  const put = (id: string, metadata = {}) =>
    writeFile(
      path.join(root, "private", `${id}.md`),
      `---\n${JSON.stringify({
        format: "knowledge-record-v1",
        id,
        title: id,
        kind: "page",
        type: "note",
        revision: 1,
        scope: access.scope,
        lifecycle: "active",
        recorded_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        ...metadata,
      })}\n---\n\nSynthetic body.\n`,
    );
  return { stores, api, runtime, access, put, root, registerMemoryIndexHook };
}
