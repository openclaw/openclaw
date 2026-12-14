import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { onTestFinished } from "vitest";
import { getWindowsSystem32ExePath } from "../../infra/windows-install-roots.js";

export async function policyScriptCommand(scriptPath: string) {
  const root = path.dirname(scriptPath);
  if (process.platform !== "win32") {
    return {
      command: process.execPath,
      args: [scriptPath],
      trustedDirs: [path.dirname(process.execPath), root],
    };
  }

  const subst = getWindowsSystem32ExePath("subst.exe");
  const letter = Array.from("ZYXWVUTSRQPONMLKJIHGFED").find(
    (drive) => spawnSync(subst, [`${drive}:`, root]).status === 0,
  );
  if (!letter) {
    throw new Error("No free drive for the private policy directory");
  }
  onTestFinished(() => {
    execFileSync(subst, [`${letter}:`, "/D"]);
  });
  const driveRoot = `${letter}:\\`;
  const command = path.join(driveRoot, path.basename(process.execPath));
  await fs.copyFile(process.execPath, command, fs.constants.COPYFILE_EXCL);
  return {
    command,
    args: [path.join(driveRoot, path.basename(scriptPath))],
    trustedDirs: [driveRoot],
  };
}
