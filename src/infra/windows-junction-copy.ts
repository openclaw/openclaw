import fs from "node:fs";
import path from "node:path";

export function copyWindowsJunction(source: string, destination: string): boolean {
  if (process.platform !== "win32" || !fs.lstatSync(source).isSymbolicLink()) {
    return true;
  }
  const target = fs.readlinkSync(source);
  if (!path.isAbsolute(target) || !fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) {
    return true;
  }
  fs.symlinkSync(target, destination, "junction");
  return false;
}
