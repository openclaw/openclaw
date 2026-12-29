import path from "node:path";
import { pathEntryExists } from "./path-existence.js";

export async function hasPendingUpdateRecoverySeal(directory: string): Promise<boolean> {
  return await pathEntryExists(path.join(directory, "manifest.json.partial"));
}

export async function assertUpdateRecoverySealComplete(directory: string): Promise<void> {
  if (await hasPendingUpdateRecoverySeal(directory)) {
    throw new Error(
      `Update capture at ${directory} has incomplete publication; retain all evidence for manual inspection.`,
    );
  }
}
