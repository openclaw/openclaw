import { root, type Root, type RootReadOptions } from "@openclaw/fs-safe/root";
import { parseDocument } from "yaml";
import { AUXILIARY_MAX_BYTES } from "./limits.js";
export const safeRoot = (rootPath: string) =>
  root(rootPath, {
    maxBytes: AUXILIARY_MAX_BYTES,
    symlinks: "reject",
    hardlinks: "reject",
  });
export async function readText(
  rootPath: string | Root,
  relative: string,
  options?: Pick<RootReadOptions, "maxBytes" | "hardlinks">,
): Promise<string> {
  const directory = typeof rootPath === "string" ? await safeRoot(rootPath) : rootPath;
  const result = await directory.read(relative, options);
  return new TextDecoder("utf-8", { fatal: true }).decode(result.buffer);
}
export const parseYaml = (raw: string): unknown => {
  const doc = parseDocument(raw, { uniqueKeys: true, schema: "core" });
  if (doc.errors.length || doc.warnings.length) {
    throw new Error(
      "Invalid YAML: " + [...doc.errors, ...doc.warnings].map((e) => e.message).join("; "),
    );
  }
  const value = doc.toJS({ maxAliasCount: 0 });
  // Reject non-JSON values and deep metadata before exposing it through the host.
  const walk = (x: unknown, depth = 0): void => {
    if (depth > 20) {
      throw new Error("Metadata nesting exceeds 20 levels");
    }
    if (x === null || typeof x === "string" || typeof x === "boolean") {
      return;
    }
    if (typeof x === "number" && Number.isFinite(x)) {
      return;
    }
    if (Array.isArray(x)) {
      x.forEach((v) => walk(v, depth + 1));
      return;
    }
    if (x && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype) {
      Object.values(x).forEach((v) => walk(v, depth + 1));
      return;
    }
    throw new Error("Metadata must contain finite JSON-compatible values");
  };
  walk(value);
  return value;
};
