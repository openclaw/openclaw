import { isDeepStrictEqual } from "node:util";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import YAML, { type Document, type Scalar, type ScalarTag } from "yaml";
import { WIKI_PAGE_GROUPS } from "./wiki-page-kinds.js";

const FRONTMATTER_PATTERN = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const CR_FRONTMATTER_PATTERN =
  /^\uFEFF?---(?:\r\n|\r(?!\n)|\n)([\s\S]*?)(?:\r\n?|\n)---[ \t]*(?:\r\n?|\n|$)/;
const NUMERIC_FRONTMATTER_TAGS = new Set(["tag:yaml.org,2002:int", "tag:yaml.org,2002:float"]);
type FrontmatterNumericSource = { value: number; source: string };

export function matchWikiFrontmatter(content: string) {
  const match = content.match(FRONTMATTER_PATTERN);
  if (!/^\uFEFF?---[\r\n]/.test(content)) {
    return null;
  }
  if (match && (!/\r(?!\n)/.test(match[1]!) || YAML.parseDocument(match[1]!).errors.length === 0)) {
    return match;
  }
  const candidate = content.match(CR_FRONTMATTER_PATTERN);
  if (!candidate) {
    return match;
  }
  const source = candidate[1]!.replace(/\r(?!\n)/g, "\n");
  const doc = YAML.parseDocument(source);
  if (doc.errors.length || !YAML.isMap(doc.contents)) {
    return match;
  }
  const pageType = doc.get("pageType");
  if (typeof pageType === "string" && pageType.trim()) {
    return [candidate[0], source] as const;
  }
  const id = doc.get("id");
  if (typeof id !== "string" || !id.trim()) {
    return match;
  }
  const heading = /^[ \t\n]*#{1,6}[ \t][^\n]*\n/.exec(source)?.[0];
  if (heading && (/^[ \t]*\n/.test(heading) || /^[ \t]*\n/.test(source.slice(heading.length)))) {
    const title = doc.get("title");
    if (
      typeof title !== "string" ||
      !title.trim() ||
      !WIKI_PAGE_GROUPS.some(({ kind }) => id.startsWith(kind + "."))
    ) {
      return match;
    }
  }
  return [candidate[0], source] as const;
}

export function renderWikiFrontmatter(
  frontmatter: Record<string, unknown>,
  original?: string,
): string {
  const source = original === undefined ? null : (matchWikiFrontmatter(original)?.[1] ?? null);
  const document = source === null ? null : readFrontmatterDocument(source);
  if (!document) {
    return YAML.stringify(frontmatter).trimEnd();
  }
  const previous = asNullableRecord(document.toJS() as unknown) ?? {};
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(frontmatter, key)) {
      document.delete(key);
    }
  }
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!Object.hasOwn(previous, key) || !isDeepStrictEqual(previous[key], value)) {
      document.set(key, value);
    }
  }
  const rendered = document.toString().replace(/(?<!\n)\n$/, "");
  return rendered.trim() === "" ? "{}" : rendered;
}

function readFrontmatterDocument(source: string): Document.Parsed | null {
  const numericSources = new WeakMap<Scalar, FrontmatterNumericSource>();
  const document = YAML.parseDocument(source, {
    keepSourceTokens: true,
    prettyErrors: false,
    customTags: (tags) =>
      tags.map((tag) => {
        if (
          typeof tag === "string" ||
          tag.collection !== undefined ||
          !NUMERIC_FRONTMATTER_TAGS.has(tag.tag) ||
          typeof tag.stringify !== "function"
        ) {
          return tag;
        }
        const stringify = tag.stringify;
        const preserveSource: NonNullable<ScalarTag["stringify"]> = (item, ...args) => {
          const original = numericSources.get(item);
          return original && Object.is(item.value, original.value)
            ? original.source
            : stringify(item, ...args);
        };
        return { ...tag, stringify: preserveSource };
      }),
  });
  if (document.errors.length > 0 || !(document.contents instanceof YAML.YAMLMap)) {
    return null;
  }
  const stringKeyed = document.contents.items.every(
    (item) => YAML.isPair(item) && YAML.isScalar(item.key) && typeof item.key.value === "string",
  );
  if (!stringKeyed || holdsAnAnchorOrExplicitTag(document.contents)) {
    return null;
  }
  YAML.visit(document, {
    Scalar(_key, node) {
      if (typeof node.value === "number" && node.source !== undefined) {
        numericSources.set(node, { value: node.value, source: node.source });
      }
    },
  });
  return document;
}

function holdsAnAnchorOrExplicitTag(node: unknown): boolean {
  if (YAML.isAlias(node)) {
    return true;
  }
  if (YAML.isNode(node) && (typeof node.anchor === "string" || typeof node.tag === "string")) {
    return true;
  }
  if (YAML.isPair(node)) {
    return holdsAnAnchorOrExplicitTag(node.key) || holdsAnAnchorOrExplicitTag(node.value);
  }
  return YAML.isCollection(node) && node.items.some((item) => holdsAnAnchorOrExplicitTag(item));
}
