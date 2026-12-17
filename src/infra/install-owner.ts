import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isMissingPathError } from "./errno.js";
import { JsonFileReadError, readJsonIfExists, readJsonSync } from "./json-files.js";

const log = createSubsystemLogger("install-owner");
const InstallOwnerSchema = z.object({
  schemaVersion: z.literal(1),
  owner: z.enum(["macos-app", "desktop-app", "container-image"]),
  displayName: z.string().trim().min(1),
  updateHint: z.string().trim().min(1),
});

export type InstallOwner = Omit<z.infer<typeof InstallOwnerSchema>, "owner"> & {
  owner: z.infer<typeof InstallOwnerSchema>["owner"] | "immutable-deployer";
};

const markerPath = (root: string) => path.join(root, "openclaw-install-owner.json");
const markerOptions = { maxBytes: 16_384 };

export function readInstallOwnerSync(root: string | null): InstallOwner | null {
  try {
    return root ? InstallOwnerSchema.parse(readJsonSync(markerPath(root), markerOptions)) : null;
  } catch {
    return null;
  }
}

export async function readInstallOwner(root: string | null): Promise<InstallOwner | null> {
  if (!root) {
    return null;
  }
  const marker = markerPath(root);
  try {
    const value = await readJsonIfExists<unknown>(marker, markerOptions);
    if (value === null) {
      await fs.access(marker);
    }
    const parsed = InstallOwnerSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  } catch (error) {
    if (
      isMissingPathError(error) ||
      (error instanceof JsonFileReadError && isMissingPathError(error.cause))
    ) {
      return null;
    }
  }
  log.warn(`Ignoring invalid install owner marker: ${marker}`);
  return null;
}

export function formatInstallOwnerMessage(owner: InstallOwner): string {
  return `Managed by ${owner.displayName}. ${owner.updateHint}`;
}
