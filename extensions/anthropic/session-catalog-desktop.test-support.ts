import fs from "node:fs/promises";
import path from "node:path";

export function desktopFixtureDataDir(home: string): string {
  return process.platform === "win32"
    ? path.join(home, "AppData", "Local", "Claude-Data", "claude_pzs8sxrjxfjjc")
    : path.join(home, "Library", "Application Support", "Claude");
}

export async function writeDesktopMetadata(
  dataDir: string,
  name: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const workspace = path.join(dataDir, "claude-code-sessions", "account", "workspace");
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, `local_${name}.json`), JSON.stringify(metadata));
}
