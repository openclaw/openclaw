import path from "node:path";
import { assertDirectoryIdentitySync } from "@openclaw/fs-safe/advanced";
import { getFsSafeNativeStatus } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import type { Root } from "@openclaw/fs-safe/root";
import { tempWorkspace } from "@openclaw/fs-safe/temp";

export async function createSandboxSkillStage(target: Root, assertCurrent: () => void) {
  // Directory publication must never replace another generation. Check before
  // unpacking Node, but leave final capability and identity checks to Root.move.
  const native = await getFsSafeNativeStatus({ probe: true });
  assertCurrent();
  if (!native.loaded) {
    throw new FsSafeError("helper-unavailable", "Sandbox publication requires native fs-safe.");
  }
  // The private parent owns only its own cleanup, even after cancellation.
  // Every payload write and publication still goes through the guarded Root.
  const workspace = await tempWorkspace({ rootDir: target.rootReal, prefix: ".skill-stage-" });
  const staging = `${path.basename(workspace.dir)}/payload`;
  return {
    staging,
    publish: (destination: string) =>
      target.move(staging, destination, {
        mutationSymlinks: "reject",
        assertBeforeMutation: () =>
          assertDirectoryIdentitySync(workspace.dir, workspace.exactIdentity),
      }),
    async cleanup() {
      if ((await workspace.cleanup()) !== "removed") {
        throw new Error("Sandbox staging cleanup could not verify its private directory.");
      }
    },
  };
}
