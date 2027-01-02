import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "@babel/parser";
import { traverseFast, type Node } from "@babel/types";
import { parse as parseYaml } from "yaml";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { intersectProfileScopes } from "./lib/model-profile-scope.mjs";
import {
  compareRatchetCounts,
  listRatchetRenames,
  loadRatchetReference,
  loadRatchetSnapshot,
  loadRatchetSources,
  parseRatchetArgs,
  parseRatchetCounts,
  reportRatchetFailures,
  resolveRatchetBase,
  type RatchetCountDelta,
} from "./lib/shrink-ratchet.mts";

const baselinePath = "config/model-profiles-lint-baseline.txt";
const fixes = {
  "no-self-blob-url":
    "Do NOT cite OpenClaw Git commits or blob URLs in metadata.sources. Remove self-blob links from the entire profile, including comments. git log already tracks code provenance; these citations bloat runtime bundles. Omit metadata.sources for OpenClaw-owned defaults or cite only an external primary model card or benchmark URL. Use the URL itself for external pins, not a 40-hex revision field.",
  "no-empty-profile-spec":
    "Empty shell profiles are forbidden. Bind models directly to their owning family profile until there is a concrete, verified behavioral override.",
  "no-scalar-leaf-wrapper":
    "Do NOT wrap a single scalar constant in a new leaf YAML. Put the behavioral lever on the owning family profile and read it from the resolved runtime modelProfile.",
  "no-sources-in-generated-runtime":
    "Strip metadata.sources in scripts/generate-model-profile-base.mjs before serializing runtime *.generated.ts modules. Regenerate them; do not edit generated files.",
  "profile-leaf-count-ratchet":
    "Consolidate into the provider's family profile instead of minting another leaf YAML. Use demand-driven layering: family -> gen/route -> rare model delta only when real data diverges. The first chat family also requires a separate maintainer policy change before adding profiles; neither --prune nor editing this baseline can grant allowances.",
};

type Rule = keyof typeof fixes;
const blob = /github\.com\/openclaw\/openclaw\/blob\//giu;
const inputs = ["*model-profiles/*.yml", "*profile*.generated.ts"];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown): number {
  if (!record(value)) {
    return value == null || (Array.isArray(value) && !value.length) ? 0 : 1;
  }
  return Object.entries(value).reduce(
    (sum, [key, field]) => sum + (key === "extends" || key === "schemaVersion" ? 0 : fields(field)),
    0,
  );
}

function generatedSourceLists(source: string) {
  if (!source.includes("sources")) {
    return 0;
  }
  let count = 0;
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  const property = (node: Node, key: string) =>
    node.type === "ObjectProperty" &&
    ((node.key.type === "Identifier" && node.key.name === key) ||
      (node.key.type === "StringLiteral" && node.key.value === key));
  traverseFast(ast, (node) => {
    if (
      node.type === "ObjectProperty" &&
      property(node, "metadata") &&
      node.value.type === "ObjectExpression" &&
      node.value.properties.some((entry) => property(entry, "sources"))
    ) {
      count += 1;
    }
    const resourceNode =
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      /(?:^|_)yaml$/iu.test(node.id.name)
        ? node.init
        : node.type === "CallExpression" &&
            node.callee.type === "MemberExpression" &&
            node.callee.object.type === "Identifier" &&
            node.callee.object.name === "JSON" &&
            node.callee.property.type === "Identifier" &&
            node.callee.property.name === "parse"
          ? node.arguments[0]
          : undefined;
    const literal =
      resourceNode?.type === "StringLiteral"
        ? resourceNode.value
        : resourceNode?.type === "TemplateLiteral" && !resourceNode.expressions.length
          ? resourceNode.quasis[0]?.value.cooked
          : undefined;
    if (
      !literal?.includes("sources") ||
      !(literal.trimStart().startsWith("{") || /^metadata:/mu.test(literal))
    ) {
      return;
    }
    const resource: unknown = parseYaml(literal);
    if (
      record(resource) &&
      record(resource.metadata) &&
      Object.hasOwn(resource.metadata, "sources")
    ) {
      count += 1;
    }
  });
  return count;
}

type Profile = Record<string, unknown>;
const astraRouteSource = "extensions/openai/model-route-contract.ts";
const astraName = "openai-gpt-6-astra";
const astraClass = "openclaw:" + astraName;
const astraSymbol = "OPENAI_GPT6_ASTRA_MODEL_PROFILE";

function isAstraClassSelector(selector: Node | null | undefined) {
  const property =
    selector?.type === "ObjectExpression" && selector.properties.length === 1
      ? selector.properties[0]
      : undefined;
  return (
    property?.type === "ObjectProperty" &&
    !property.computed &&
    property.key.type === "Identifier" &&
    property.key.name === "classId" &&
    property.value.type === "StringLiteral" &&
    property.value.value === astraClass
  );
}

function readAuthoredAstraRoute(source: string | undefined) {
  if (!source) {
    return undefined;
  }
  const declaration = parse(source, { sourceType: "module", plugins: ["typescript"] })
    .program.body.flatMap((statement) =>
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration?.type === "VariableDeclaration" &&
      statement.declaration.kind === "const"
        ? statement.declaration.declarations
        : [],
    )
    .find(({ id }) => id.type === "Identifier" && id.name === "OPENAI_GPT_6_ASTRA_PROFILE_ROUTE");
  const expression =
    declaration?.init?.type === "TSAsExpression" ? declaration.init.expression : declaration?.init;
  if (expression?.type !== "ObjectExpression") {
    return undefined;
  }
  const routeFields = new Map<string, Node>();
  for (const property of expression.properties) {
    if (property.type !== "ObjectProperty" || property.computed) {
      return undefined;
    }
    const key =
      property.key.type === "Identifier"
        ? property.key.name
        : property.key.type === "StringLiteral"
          ? property.key.value
          : undefined;
    if (!key || routeFields.has(key)) {
      return undefined;
    }
    routeFields.set(key, property.value);
  }
  const name = routeFields.get("profileName");
  const parent = routeFields.get("parentProfileId");
  const classId = routeFields.get("classId");
  if (
    name?.type !== "StringLiteral" ||
    name.value !== astraName ||
    parent?.type !== "StringLiteral" ||
    classId?.type !== "StringLiteral" ||
    classId.value !== astraClass
  ) {
    return undefined;
  }
  return { parent: parent.value, classId: classId.value };
}

function matchesCompiledAstraScope(value: unknown, classId: string) {
  if (!record(value)) {
    return false;
  }
  const { modelIds, ...scope } = value;
  return (
    isDeepStrictEqual(scope, { providers: ["openai"], classes: [classId], tasks: ["chat"] }) &&
    (modelIds === undefined ||
      (Array.isArray(modelIds) &&
        modelIds.length > 0 &&
        modelIds.every(
          (model) =>
            record(model) &&
            Object.keys(model).length === 1 &&
            typeof model.exact === "string" &&
            model.exact.length > 0 &&
            model.exact.trim() === model.exact,
        )))
  );
}

function compiledAncestors(sources: Map<string, string>, registry: Map<string, Profile>) {
  const source = sources.get("src/agents/model-profiles/plugin-bindings.generated.ts");
  const ancestors = new Set<Profile>();
  if (!source?.includes("PLUGIN_MODEL_PROFILE_ANCESTORS")) {
    return ancestors;
  }
  const authoredAstra = readAuthoredAstraRoute(sources.get(astraRouteSource));
  const symbols = new Map<string, Profile>();
  const privateSymbols = new Set<string>();
  const boundSymbols = new Set<string>();
  let hasAstraBinding = false;
  let compiledOnlyAstra: Profile | undefined;
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  for (const statement of ast.program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") {
      continue;
    }
    for (const { id, init } of declaration.declarations) {
      if (id.type !== "Identifier" || !init) {
        continue;
      }
      const initializer = init.type === "TSAsExpression" ? init.expression : init;
      if (initializer.type === "ArrayExpression") {
        for (const item of initializer.elements) {
          if (id.name === "PLUGIN_MODEL_PROFILE_ANCESTORS" && item?.type === "Identifier") {
            privateSymbols.add(item.name);
          }
          if (id.name === "PLUGIN_MODEL_PROFILE_BINDINGS" && item?.type === "ArrayExpression") {
            const symbol = item.elements[0];
            if (symbol?.type === "Identifier") {
              boundSymbols.add(symbol.name);
              hasAstraBinding ||=
                symbol.name === astraSymbol && isAstraClassSelector(item.elements[1]);
            }
          }
        }
        continue;
      }
      const call = initializer;
      if (
        call.type !== "CallExpression" ||
        call.callee.type !== "MemberExpression" ||
        call.callee.object.type !== "Identifier" ||
        call.callee.object.name !== "JSON" ||
        call.callee.property.type !== "Identifier" ||
        call.callee.property.name !== "parse" ||
        call.arguments[0]?.type !== "StringLiteral"
      ) {
        continue;
      }
      const resource: unknown = JSON.parse(call.arguments[0].value);
      if (!record(resource) || !record(resource.metadata)) {
        continue;
      }
      const { namespace, name } = resource.metadata;
      if (typeof namespace !== "string" || typeof name !== "string") {
        continue;
      }
      const profile = registry.get(`${namespace}/${name}`);
      if (
        profile &&
        profile.extends === resource.extends &&
        isDeepStrictEqual(profile.spec, resource.spec)
      ) {
        symbols.set(id.name, profile);
      } else if (
        !profile &&
        id.name === astraSymbol &&
        namespace === "openclaw" &&
        name === astraName &&
        authoredAstra &&
        resource.extends === authoredAstra.parent &&
        resource.requiredOwners === undefined &&
        isDeepStrictEqual(resource.spec, {}) &&
        matchesCompiledAstraScope(resource.appliesTo, authoredAstra.classId)
      ) {
        compiledOnlyAstra = resource;
      }
    }
  }
  const privateLayers = new Set<Profile>();
  for (const name of privateSymbols) {
    const layer = symbols.get(name);
    if (layer && !layer.appliesTo && !boundSymbols.has(name)) {
      privateLayers.add(layer);
    }
  }
  for (const name of boundSymbols) {
    let child =
      symbols.get(name) ??
      (hasAstraBinding && name === astraSymbol ? compiledOnlyAstra : undefined);
    while (typeof child?.extends === "string") {
      const parent = registry.get(child.extends);
      if (!parent || !privateLayers.has(parent) || ancestors.has(parent)) {
        break;
      }
      ancestors.add(parent);
      child = parent;
    }
  }
  return ancestors;
}

function hasChatScope(profile: Profile, registry: Map<string, Profile>) {
  const visited = new Set<Profile>();
  const scopes: string[][] = [];
  let layer: Profile | undefined = profile;
  while (layer) {
    if (visited.has(layer)) {
      throw new Error(`Cyclic profile ancestry at ${String(layer.extends)}`);
    }
    visited.add(layer);
    const tasks = record(layer.appliesTo) ? layer.appliesTo.tasks : undefined;
    if (Array.isArray(tasks)) {
      scopes.push(tasks.filter((task: unknown): task is string => typeof task === "string"));
    }
    layer = typeof layer.extends === "string" ? registry.get(layer.extends) : undefined;
  }
  return intersectProfileScopes(scopes)?.includes("chat") ?? false;
}

function selfCommitReferences(citations: unknown): number {
  if (!Array.isArray(citations)) {
    return 0;
  }
  let count = 0;
  for (const entry of citations) {
    if (!record(entry)) {
      continue;
    }
    if (typeof entry.revision === "string" && /^[\da-f]{40}$/iu.test(entry.revision)) {
      count += 1;
    }
    const url = typeof entry.uri === "string" ? URL.parse(entry.uri) : null;
    if (
      url?.hostname === "github.com" &&
      /^\/openclaw\/openclaw\/commit\/[^/]+/iu.test(url.pathname)
    ) {
      count += 1;
    }
  }
  return count;
}

function collect(sources: Map<string, string>) {
  const profiles = new Map<string, Profile>();
  const registry = new Map<string, Profile>();
  for (const [file, source] of sources) {
    if (!file.endsWith(".yml")) {
      continue;
    }
    const profile: unknown = parseYaml(source);
    if (!record(profile)) {
      throw new Error(`${file}: expected a profile mapping`);
    }
    profiles.set(file, profile);
    if (record(profile.metadata)) {
      const { namespace, name } = profile.metadata;
      if (typeof namespace === "string" && typeof name === "string") {
        registry.set(`${namespace}/${name}`, profile);
      }
    }
  }
  const ancestors = compiledAncestors(sources, registry);
  const counts = new Map<string, number>();
  for (const [file, source] of sources) {
    if (file === astraRouteSource) {
      continue;
    }
    const add = (rule: Rule, count = 1, owner = file) => {
      if (count > 0) {
        const key = `${rule} ${owner}`;
        counts.set(key, (counts.get(key) ?? 0) + count);
      }
    };
    const blobs = source.match(blob)?.length ?? 0;
    if (file.endsWith(".generated.ts")) {
      add("no-sources-in-generated-runtime", generatedSourceLists(source) + blobs);
      continue;
    }
    const profile = profiles.get(file);
    if (!profile) {
      throw new Error(`${file}: missing profile`);
    }
    const citations = record(profile.metadata) ? profile.metadata.sources : undefined;
    add("no-self-blob-url", blobs + selfCommitReferences(citations));
    const size = fields(profile.spec);
    if (!size) {
      add("no-empty-profile-spec");
    }
    const chat = hasChatScope(profile, registry) && !ancestors.has(profile);
    if (chat) {
      add("profile-leaf-count-ratchet", 1, path.posix.dirname(file));
    }
    if (size === 1 && (chat || profile.pluginOnly === true)) {
      add("no-scalar-leaf-wrapper");
    }
  }
  return counts;
}

function readCounts(root: string, staged: boolean, ref?: string) {
  const args = ref
    ? ["ls-tree", "-r", "--name-only", "-z", ref]
    : [
        "ls-files",
        "-z",
        "--cached",
        ...(staged ? [] : ["-t", "--others", "--exclude-standard"]),
        "--",
        ...inputs,
        astraRouteSource,
        baselinePath,
      ];
  const sparse = new Set<string>();
  const files = execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .map((entry) => {
      if (staged || ref) {
        return entry;
      }
      const file = entry.slice(2);
      if (entry.startsWith("S ")) {
        sparse.add(file);
      }
      return file;
    })
    .filter(
      (file) =>
        file === astraRouteSource ||
        /(?:^|\/)model-profiles\/[^/]+\.yml$|profile.*\.generated\.ts$/u.test(file),
    );
  if (staged || ref) {
    return {
      counts: collect(loadRatchetSources(root, files, ref)),
      indexedBaseline: true,
    };
  }
  const sources = new Map<string, string>();
  const omitted: string[] = [];
  for (const file of files) {
    const absolute = path.join(root, file);
    if (fs.existsSync(absolute)) {
      sources.set(file, fs.readFileSync(absolute, "utf8"));
    } else if (sparse.has(file)) {
      omitted.push(file);
    }
  }
  return {
    counts: collect(new Map([...sources, ...loadRatchetSources(root, omitted)])),
    indexedBaseline: sparse.has(baselinePath) && !fs.existsSync(path.join(root, baselinePath)),
  };
}

function findings(title: string, deltas: RatchetCountDelta[]) {
  return Object.entries(fixes).map(([rule, fix]) => ({
    title: `${title} [${rule}] ${fix}`,
    entries: deltas
      .filter(({ entry }) => entry.startsWith(`${rule} `))
      .map(
        ({ entry, current, allowed }) => `${entry.slice(rule.length + 1)}: ${current} > ${allowed}`,
      ),
  }));
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  try {
    const args = parseRatchetArgs(argv);
    if (args.prune && args.staged) {
      throw new Error("--prune cannot be combined with --staged");
    }
    const parseBaseline = (text: string) => {
      const counts = parseRatchetCounts(text, baselinePath);
      for (const key of counts.keys()) {
        if (!Object.keys(fixes).some((rule) => key.startsWith(`${rule} `))) {
          throw new Error(`Unknown model profile rule: ${key}`);
        }
      }
      return counts;
    };
    const ref = resolveRatchetBase(root, args);
    const reference =
      ref &&
      (loadRatchetReference(root, ref, baselinePath, parseBaseline) ??
        readCounts(root, false, ref).counts);
    const { counts: current, indexedBaseline } = readCounts(root, args.staged);
    const baseline =
      args.prune && !indexedBaseline && reference && !fs.existsSync(path.join(root, baselinePath))
        ? reference
        : loadRatchetSnapshot(root, baselinePath, indexedBaseline, parseBaseline);
    const needsPrune = args.prune && (!indexedBaseline || !isDeepStrictEqual(current, baseline));
    function transfer(sourceRef: string, counts: Map<string, number>) {
      for (const { from, to } of listRatchetRenames(
        root,
        sourceRef,
        args.staged,
        inputs,
        "exact",
      )) {
        if (path.posix.dirname(from) !== path.posix.dirname(to)) {
          continue;
        }
        for (const rule of Object.keys(fixes)) {
          if (rule === "profile-leaf-count-ratchet") {
            continue;
          }
          const previous = `${rule} ${from}`;
          const next = `${rule} ${to}`;
          if (!current.has(next) || current.has(previous)) {
            continue;
          }
          const allowed = counts.get(previous);
          if (allowed && !counts.has(next)) {
            counts.delete(previous);
            counts.set(next, allowed);
          }
        }
      }
    }
    if (ref && reference) {
      transfer(ref, reference);
      if (args.prune && baseline !== reference) {
        transfer("HEAD", baseline);
        if (ref !== "HEAD") {
          transfer(ref, baseline);
        }
      }
    }
    const delta = compareRatchetCounts(current, baseline);
    const expanded = reference ? compareRatchetCounts(baseline, reference).increased : [];
    if (
      reportRatchetFailures([
        ...findings("New model profile debt", delta.increased),
        ...findings("Baseline may only shrink", expanded),
      ])
    ) {
      return 1;
    }
    if (needsPrune) {
      fs.mkdirSync(path.dirname(path.join(root, baselinePath)), { recursive: true });
      const rows = [...current.keys()].toSorted().map((key) => `${key}\t${current.get(key)}`);
      fs.writeFileSync(
        path.join(root, baselinePath),
        [
          "# Model profile debt by rule and path. Shrink with node scripts/check-model-profiles-lint.mts --prune.",
          ...rows,
          "",
        ].join("\n"),
      );
    } else if (
      reportRatchetFailures([
        {
          title: `Shrink ${baselinePath} with node scripts/check-model-profiles-lint.mts --prune:`,
          entries: delta.decreased.map(
            ({ entry, current: count, allowed }) => `${entry}: ${count} < ${allowed}`,
          ),
        },
      ])
    ) {
      return 1;
    }
    console.log(`Model profile lint OK: ${current.size} grandfathered entries.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}
