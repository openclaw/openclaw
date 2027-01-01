import path from "node:path";
import {
  assertDirectoryIdentitySync,
  createDirectory,
  readDirectoryIdentity,
} from "@openclaw/fs-safe/advanced";
import { getFsSafeNativeStatus } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root, type Root } from "@openclaw/fs-safe/root";
import { tempWorkspace } from "@openclaw/fs-safe/temp";

export async function createSandboxSkillStage(
  target: Root,
  destination: string,
  assertCurrent: () => void,
) {
  const native = await getFsSafeNativeStatus({ probe: true });
  assertCurrent();
  if (!native.loaded && native.mode === "require") {
    throw new FsSafeError("helper-unavailable", "Sandbox publication requires native fs-safe.");
  }
  const workspace = native.loaded
    ? await tempWorkspace({ rootDir: target.rootReal, prefix: ".skill-stage-" })
    : undefined;
  const staging = workspace ? `${path.basename(workspace.dir)}/payload` : destination;
  const directory = workspace?.dir ?? (await target.resolve(destination));
  if (!workspace) {
    if (path.relative(target.rootReal, directory) !== path.normalize(destination)) {
      throw new FsSafeError("path-mismatch", "Sandbox publication destination changed.");
    }
    await createDirectory(directory, { mode: 0o755, assertBeforeMutation: assertCurrent });
  }
  const identity = workspace?.exactIdentity ?? (await readDirectoryIdentity(directory));
  const assertStage = () => assertDirectoryIdentitySync(directory, identity);
  const policy = { mutationSymlinks: "reject", assertBeforeMutation: assertStage } as const;
  let published = false;
  return {
    staging,
    create: (file: string, data: Buffer, mode: number) =>
      target.create(`${staging}/${file}`, data, {
        ...policy,
        mkdir: true,
        atomic: !workspace,
        mode,
      }),
    publish: async () => {
      assertCurrent();
      assertStage();
      if (workspace) {
        await target.move(staging, destination, policy);
      }
      published = true;
    },
    cleanup: async () => {
      if (workspace) {
        if ((await workspace.cleanup()) !== "removed") {
          throw new Error("Sandbox staging cleanup could not verify its private directory.");
        }
      } else if (!published) {
        assertStage();
        const cleanupRoot = await root(target.rootReal);
        await cleanupRoot.remove(staging, { ...policy, recursive: true });
      }
    },
  };
}
