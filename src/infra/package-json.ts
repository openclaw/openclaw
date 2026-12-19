import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString as normalizeString } from "@openclaw/normalization-core/string-coerce";
import { tryReadJson } from "./json-files.js";

export function isPackageDependencyName(name: string): boolean {
  if (name.startsWith("@")) {
    const parts = name.split("/");
    return (
      parts.length === 2 && parts.every((part) => part.length > 0 && part !== "." && part !== "..")
    );
  }
  return (
    name.length > 0 && !name.includes("/") && !name.includes("\\") && name !== "." && name !== ".."
  );
}

async function readPackageJson(root: string, options?: { maxBytes: number }) {
  return asNullableRecord(await tryReadJson<unknown>(path.join(root, "package.json"), options));
}

export async function readPackageVersion(
  root: string,
  options?: { maxBytes: number },
): Promise<string | null> {
  return normalizeString((await readPackageJson(root, options))?.version);
}

export async function readPackageName(root: string): Promise<string | null> {
  return normalizeString((await readPackageJson(root))?.name);
}

export async function readPackageManagerSpec(root: string): Promise<string | null> {
  return normalizeString((await readPackageJson(root))?.packageManager);
}

export async function hasPackageScript(root: string, name: string): Promise<boolean> {
  const scripts = asNullableRecord((await readPackageJson(root))?.scripts);
  return (
    scripts !== null && Object.hasOwn(scripts, name) && normalizeString(scripts[name]) !== null
  );
}
