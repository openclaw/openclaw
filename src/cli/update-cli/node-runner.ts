import path from "node:path";

export function resolveNodeRunner(): string {
  const base = path.basename(process.execPath).trim().toLowerCase();
  return process.versions.bun || base === "node" || base === "node.exe" ? process.execPath : "node";
}
