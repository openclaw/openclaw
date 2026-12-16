export type FileKind =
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

type SuffixTrieNode = {
  pathCount: number;
  children: Map<string, SuffixTrieNode>;
};

export function shortestFileLabels(paths: readonly string[]): Map<string, string> {
  const unique = [...new Set(paths)];
  const segmentsByPath = new Map(unique.map((path) => [path, path.split(PATH_SEPARATOR_RE)]));
  const suffixTrie: SuffixTrieNode = { pathCount: 0, children: new Map() };
  for (const segments of segmentsByPath.values()) {
    let node = suffixTrie;
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i]!;
      let child = node.children.get(segment);
      if (!child) {
        child = { pathCount: 0, children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
      node.pathCount += 1;
    }
  }
  const labels = new Map<string, string>();
  for (const [path, segments] of segmentsByPath) {
    let node = suffixTrie;
    let depth = segments.length;
    for (let candidate = 1; candidate <= segments.length; candidate++) {
      node = node.children.get(segments[segments.length - candidate]!) ?? node;
      if (node.pathCount === 1 || candidate === segments.length) {
        depth = candidate;
        break;
      }
    }
    labels.set(path, segments.slice(-depth).join(path.includes("\\") ? "\\" : "/"));
  }
  return labels;
}
