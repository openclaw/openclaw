import path from "node:path";

export function basenameFromAnyPath(value: string): string {
  const base = path.win32.basename(path.posix.basename(value));
  return base === "." || base === ".." ? "" : base;
}

export function extnameFromAnyPath(value: string): string {
  return path.extname(basenameFromAnyPath(value));
}

export function nameFromAnyPath(value: string): string {
  return path.parse(basenameFromAnyPath(value)).name;
}
