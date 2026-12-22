import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

type IdentityModule = typeof import("@openclaw/proc-safe/identity");
let packageRoots: readonly string[] | undefined;
let identity: IdentityModule | undefined;

export function selectPackageActivationNativeRoots(roots: readonly string[]): void {
  packageRoots = roots;
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function loadFreeBsdProcessIdentityNative(): IdentityModule | undefined {
  if (!packageRoots) {
    return undefined;
  }
  if (identity) {
    return identity;
  }
  for (const root of packageRoots) {
    const candidate = path.join(
      root,
      "node_modules",
      "@openclaw",
      "proc-safe",
      "dist",
      "identity.js",
    );
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const realRoot = fs.realpathSync(root);
    const entry = fs.realpathSync(candidate);
    const require = createRequire(entry);
    let nativeEntry: string;
    try {
      nativeEntry = fs.realpathSync(require.resolve(`@openclaw/proc-safe-freebsd-${process.arch}`));
    } catch {
      continue;
    }
    if (isInside(realRoot, entry) && isInside(realRoot, nativeEntry)) {
      // SAFETY: The recorded tree's public entry and private platform addon are checked above.
      return (identity = require(entry) as IdentityModule);
    }
  }
  throw new Error("Package recovery found no recorded FreeBSD native runtime");
}
