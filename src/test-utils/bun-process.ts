import path from "node:path";

export function resolveTestBunSourceArgs(repoRoot: string): string[] {
  return ["--tsconfig-override", path.join(repoRoot, "tsconfig.json")];
}
