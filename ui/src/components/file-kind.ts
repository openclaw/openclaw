import { shortestSuffixLabels } from "../lib/shortest-suffix-labels.ts";

type FileKind =
  | "skill"
  | "markdown"
  | "component"
  | "package"
  | "data"
  | "shell"
  | "image"
  | "code"
  | "file";

const FILE_KIND_BY_NAME: Record<string, FileKind> = {
  "bun.lock": "package",
  "package-lock.json": "package",
  "package.json": "package",
  "pnpm-lock.yaml": "package",
  "skill.md": "skill",
  "yarn.lock": "package",
};

const FILE_EXTENSIONS_BY_KIND: ReadonlyArray<readonly [FileKind, readonly string[]]> = [
  ["component", ["astro", "jsx", "svelte", "tsx", "vue"]],
  [
    "data",
    ["cfg", "conf", "ini", "json", "jsonc", "lock", "plist", "proto", "toml", "xml", "yaml", "yml"],
  ],
  ["image", ["avif", "gif", "ico", "jpeg", "jpg", "png", "svg", "webp"]],
  ["markdown", ["markdown", "md", "mdx"]],
  ["shell", ["bash", "fish", "sh", "zsh"]],
  [
    "code",
    [
      "c",
      "cc",
      "cjs",
      "cpp",
      "cs",
      "css",
      "cts",
      "go",
      "h",
      "hpp",
      "htm",
      "html",
      "java",
      "js",
      "kt",
      "kts",
      "less",
      "mjs",
      "mts",
      "php",
      "py",
      "rb",
      "rs",
      "scss",
      "sql",
      "swift",
      "ts",
    ],
  ],
];
const FILE_KIND_BY_EXTENSION = new Map(
  FILE_EXTENSIONS_BY_KIND.flatMap(([kind, extensions]) =>
    extensions.map((extension) => [extension, kind] as const),
  ),
);

const PATH_SEPARATOR_RE = /[\\/]/;

export function fileKindForPath(path: string): FileKind {
  const name = (path.split(PATH_SEPARATOR_RE).at(-1) ?? path).toLowerCase();
  if (Object.hasOwn(FILE_KIND_BY_NAME, name)) {
    return FILE_KIND_BY_NAME[name]!;
  }
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  return FILE_KIND_BY_EXTENSION.get(extension) ?? "file";
}

export function shortestFileLabels(paths: readonly string[]): Map<string, string> {
  const unique = [...new Set(paths)];
  const segmentsByPath = new Map(unique.map((path) => [path, path.split(PATH_SEPARATOR_RE)]));
  return shortestSuffixLabels(segmentsByPath, (path, segments, depth) => {
    const suffix = depth === undefined ? segments : segments.slice(-depth);
    return suffix.join(path.includes("\\") ? "\\" : "/");
  });
}

export function hasFileLabelCollision(
  previous: Iterable<string>,
  appended: Iterable<string>,
): boolean {
  const basename = (path: string) => path.split(PATH_SEPARATOR_RE).at(-1)!;
  const byBasename = new Map<string, string | null>();
  for (const path of previous) {
    const name = basename(path);
    byBasename.set(name, byBasename.has(name) && byBasename.get(name) !== path ? null : path);
  }
  for (const path of appended) {
    const existing = byBasename.get(basename(path));
    if (existing !== undefined && existing !== path) {
      return true;
    }
  }
  return false;
}
