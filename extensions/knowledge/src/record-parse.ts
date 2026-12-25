import { Compile } from "typebox/compile";
import { parseYaml } from "./files.js";
import { Envelope, type LoadedRecord, type Scope } from "./model.js";
import { digest } from "./scan-primitives.js";
import { hydrateMetadata } from "./source-records.js";
import { scopeKey } from "./storage-types.js";

const compileScope = () => Compile(Envelope.properties.scope);
let scopeValidator: ReturnType<typeof compileScope> | undefined;
function sameScope(authored: unknown, scope: Scope): boolean {
  return (
    (scopeValidator ??= compileScope()).Check(authored) &&
    // Sample and private scopes share a key, but a sample record is never private memory.
    authored.visibility === scope.visibility &&
    scopeKey(authored) === scopeKey(scope)
  );
}

export function parseRecord(
  file: string,
  raw: string,
  scope: Scope,
  readDescriptor: (path: string) => string,
): LoadedRecord | undefined {
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) {
    throw new Error("Expected a closed YAML frontmatter block");
  }
  const authored = parseYaml(match[1]!);
  const candidate =
    authored && typeof authored === "object" && "scope" in authored ? authored.scope : undefined;
  if (!sameScope(candidate, scope)) {
    return undefined;
  }
  const metadata = hydrateMetadata(authored, readDescriptor);
  return {
    id: metadata.id,
    title: metadata.title,
    kind: metadata.kind,
    type: metadata.type ?? metadata.label ?? metadata.claim_kind ?? "",
    path: file,
    revision: metadata.revision,
    lifecycle: metadata.lifecycle,
    valid: true,
    metadata,
    body: raw.slice(match[0].length),
    raw,
    hash: digest(raw),
  };
}
