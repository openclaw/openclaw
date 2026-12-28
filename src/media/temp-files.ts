import fs from "node:fs/promises";
import { captureChannelReadScope } from "../shared/channel-read-authority.js";

export async function unlinkIfExists(filePath: string | null | undefined): Promise<void> {
  if (!filePath) {
    return;
  }
  const readScope = captureChannelReadScope();
  if (readScope) {
    await readScope.discardResource(filePath);
    return;
  }
  try {
    await fs.unlink(filePath);
  } catch {}
}
