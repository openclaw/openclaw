import { relative } from "node:path";
import { isPathRelativeEscape } from "@openclaw/fs-safe/path";
import type { Root } from "../infra/fs-safe.js";

export function templateContainedRelativePath(root: string, target: string): string | undefined {
  const child = relative(root, target);
  return child !== "" && !isPathRelativeEscape(child) ? child : undefined;
}

export async function occupiedTemplatePath(root: Root, destination: string) {
  let prefix = "";
  for (const part of destination.split("/")) {
    prefix = prefix ? prefix + "/" + part : part;
    if (!(await root.exists(prefix))) {
      return undefined;
    }
    if (prefix === destination || !(await root.stat(prefix)).isDirectory) {
      return prefix;
    }
  }
  return undefined;
}
