import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { build } from "esbuild";
import { IsLiteralString, Type } from "typebox";
import * as Format from "typebox/format";
import {
  Build,
  BuildContext,
  CreateFunction,
  GetExternal,
  GetFunctions,
  HasUnevaluated,
  Intern,
  IsAdditionalProperties,
  IsId,
  IsProperties,
  IsRef,
  ResetExternal,
  ResetFunctions,
  ResetUnique,
  Stack,
  type XSchema,
} from "typebox/schema";
import { Memory } from "typebox/system";

export type StandaloneValidatorEntry = {
  name: string;
  schema: XSchema;
  context?: Record<PropertyKey, XSchema>;
};

export type StandaloneValidatorOptions = {
  resolveDir?: string;
  imports?: readonly string[];
  externals?: ReadonlyMap<unknown, string>;
  shareSchemaFunctions?: boolean;
  hoistSchemaFunctions?: boolean;
};

const typeboxBuildRoot = path.dirname(fileURLToPath(import.meta.resolve("typebox")));
type SyntaxNode = { type: string; [key: string]: unknown };

function isSyntaxNode(value: unknown): value is SyntaxNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function identifier(value: unknown): string | undefined {
  return isSyntaxNode(value) && value.type === "Identifier" && typeof value.name === "string"
    ? value.name
    : undefined;
}

function visitSyntax(source: string, callback: (node: SyntaxNode) => void): void {
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) {
      return;
    }
    if (isSyntaxNode(value)) {
      callback(value);
    }
    for (const entry of Object.values(value)) {
      visit(entry);
    }
  };
  visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
}

function onlyStringUniqueItems(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return true;
  }
  if (
    "uniqueItems" in value &&
    value.uniqueItems === true &&
    !(Type.IsArray(value) && Type.IsUnion(value.items) && value.items.anyOf.every(IsLiteralString))
  ) {
    return false;
  }
  return Object.values(value).every(onlyStringUniqueItems);
}

function countWithoutReducerParameterWrites(runtime: string): string {
  const rewritten = runtime.replace(/\?\+\+(result\d*):\1,0\)/g, "?$1+1:$1,0)");
  if (/\+\+result\d*\b/.test(rewritten)) {
    throw new Error("Unsupported TypeBox counting reducer shape");
  }
  return rewritten;
}

function removeStringEnumHashing(source: string): string {
  const ranges: Array<{ start: number; end: number }> = [];
  visitSyntax(source, (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = node.callee;
    const argument =
      Array.isArray(node.arguments) && node.arguments.length === 1 ? node.arguments[0] : undefined;
    if (
      isSyntaxNode(callee) &&
      callee.type === "MemberExpression" &&
      callee.computed === false &&
      identifier(callee.property) === "map" &&
      isSyntaxNode(callee.object) &&
      typeof callee.object.end === "number" &&
      typeof node.end === "number" &&
      isSyntaxNode(argument) &&
      argument.type === "MemberExpression" &&
      argument.computed === false &&
      identifier(argument.object) === "Hashing" &&
      identifier(argument.property) === "Hash"
    ) {
      ranges.push({ start: callee.object.end, end: node.end });
    }
  });
  let rewritten = source;
  for (const { start, end } of ranges.toSorted((a, b) => b.start - a.start)) {
    rewritten = rewritten.slice(0, start) + rewritten.slice(end);
  }
  return rewritten;
}

function compilerHelpers(source: string): Array<{ name: string; start: number; end: number }> {
  const references: Array<{ name: string; start: number; end: number }> = [];
  visitSyntax(source, (node) => {
    if (node.type !== "MemberExpression") {
      return;
    }
    const namespace = identifier(node.object);
    if (namespace === "Guard" || namespace === "Hashing") {
      const name = node.computed === false ? identifier(node.property) : undefined;
      if (!name) {
        throw new Error(`Unsupported dynamic standalone TypeBox helper: ${namespace}`);
      }
      if (typeof node.start !== "number" || typeof node.end !== "number") {
        throw new Error("Standalone helper reference has no source range");
      }
      references.push({ name: `${namespace}.${name}`, start: node.start, end: node.end });
    }
  });
  return references;
}

export function assertStandaloneValidatorSource(source: string): void {
  const generators = new Set(["eval", "Function", "require"]);
  visitSyntax(source, (node) => {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ImportExpression" ||
      ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
        node.source)
    ) {
      throw new Error("Generated validators must not import runtime dependencies");
    }
    if (node.type !== "CallExpression" && node.type !== "NewExpression") {
      return;
    }
    let name = identifier(node.callee);
    if (
      isSyntaxNode(node.callee) &&
      node.callee.type === "MemberExpression" &&
      identifier(node.callee.object) === "globalThis"
    ) {
      name = node.callee.computed === false ? identifier(node.callee.property) : undefined;
    }
    if (name && generators.has(name)) {
      throw new Error("Generated validators must be standalone and codegen-free");
    }
  });
}

function builtInFormats(): Map<unknown, { name: string; module: string }> {
  const exports = new Map(Object.entries(Format));
  return new Map(
    Format.Entries().flatMap(([format, check]) =>
      exports.get(check.name) === check
        ? [[check, { name: check.name, module: format.replaceAll("-", "_") }]]
        : [],
    ),
  );
}

export function emitStandaloneValidatorSource(
  binding: string,
  functions: string,
  variables: readonly unknown[],
  entry: string,
  options: StandaloneValidatorOptions & {
    externalIdentifier?: string;
    moduleEntries?: ReadonlyArray<{ name: string; expression: string }>;
  } = {},
): { source: string; imports: string[] } {
  const imports = new Set(options.imports ?? []);
  const formats = builtInFormats();
  const active = new WeakSet<object>();
  const unsupported = (owner: string): never => {
    throw new Error(`${owner}: unsupported standalone external value; bind its static owner`);
  };
  const property = (object: object, key: string, owner: string): string => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      return unsupported(owner);
    }
    return external(descriptor.value, owner);
  };
  const external = (value: unknown, owner: string): string => {
    const authored = options.externals?.get(value);
    if (authored !== undefined) {
      return authored;
    }
    if (value instanceof RegExp) {
      return value.toString();
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      const literal = JSON.stringify(value);
      if (literal !== undefined) {
        return literal;
      }
    }
    const format = formats.get(value);
    if (format) {
      const source = path.join(typeboxBuildRoot, "format", `${format.module}.mjs`);
      imports.add(`import { ${format.name} } from ${JSON.stringify(source)};`);
      return format.name;
    }
    if (typeof value === "object" && value !== null) {
      if (active.has(value)) {
        return unsupported(owner);
      }
      active.add(value);
      try {
        if (Array.isArray(value)) {
          if (Reflect.ownKeys(value).length !== value.length + 1) {
            return unsupported(owner);
          }
          return `[${Array.from({ length: value.length }, (_, index) => property(value, String(index), owner)).join(",")}]`;
        }
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          return unsupported(owner);
        }
        const entries = Reflect.ownKeys(value).map((key) => {
          if (typeof key !== "string") {
            return unsupported(owner);
          }
          return `[${JSON.stringify(key)}]: ${property(value, key, owner)}`;
        });
        const literal = `({ ${entries.join(",")} })`;
        return prototype === null ? `Object.assign(Object.create(null), ${literal})` : literal;
      } finally {
        active.delete(value);
      }
    }
    return unsupported(owner);
  };

  const captures = variables.map((value) => external(value, binding));
  const declarations = `const ${options.externalIdentifier ?? "External"} = [${captures.join(",")}];
    ${functions};`;
  const source = options.moduleEntries
    ? `${declarations}\n${options.moduleEntries.map(({ name, expression }) => `export const ${name} = ${expression};`).join("\n")}`
    : `export const ${binding} = /* @__PURE__ */ (() => {
      ${declarations}
      return ${entry};
    })();`;
  const helpers: Record<string, { module: string; name: string }> = {
    "Guard.CodePointCount": { module: "guard/unicode/unicode.mjs", name: "CodePointCount" },
    "Guard.IsConstructor": { module: "guard/guard.mjs", name: "IsConstructor" },
    "Guard.IsDeepEqual": { module: "guard/guard.mjs", name: "IsDeepEqual" },
    "Guard.IsMultipleOf": { module: "guard/guard.mjs", name: "IsMultipleOf" },
    "Hashing.Hash": { module: "system/hashing/hash.mjs", name: "Hash" },
  };
  const references = compilerHelpers(source);
  for (const reference of new Set(references.map(({ name }) => name))) {
    if (!Object.hasOwn(helpers, reference)) {
      throw new Error(`Unsupported standalone TypeBox helper: ${reference}`);
    }
  }
  for (const [reference, helper] of Object.entries(helpers)) {
    if (!references.some(({ name }) => name === reference)) {
      continue;
    }
    imports.add(
      `import { ${helper.name} as __${reference.replace(".", "_")} } from ${JSON.stringify(path.join(typeboxBuildRoot, helper.module))};`,
    );
  }
  let boundSource = source;
  for (const { name, start, end } of references.toSorted(
    (left, right) => right.start - left.start,
  )) {
    boundSource = `${boundSource.slice(0, start)}__${name.replace(".", "_")}${boundSource.slice(end)}`;
  }
  return {
    source: boundSource,
    imports: [...imports],
  };
}

function hasNestedScope(schema: unknown, visited: WeakSet<object>): boolean {
  if (typeof schema !== "object" || schema === null || visited.has(schema)) {
    return false;
  }
  visited.add(schema);
  return (
    ("$id" in schema && typeof schema.$id === "string") ||
    ("$dynamicRef" in schema && typeof schema.$dynamicRef === "string") ||
    ("$recursiveRef" in schema && typeof schema.$recursiveRef === "string") ||
    Object.values(schema).some((value) => hasNestedScope(value, visited))
  );
}

function sharedValidatorEntries(entries: readonly StandaloneValidatorEntry[]) {
  const resources = entries[0]?.context;
  if (entries.some(({ context }) => context !== resources)) {
    throw new Error("Shared standalone checks require the same schema context for every entry");
  }
  if (resources !== undefined) {
    // TypeBox caches functions by schema identity and lexical base. Share only
    // named static resources whose retrieval URL matches their declared base.
    const roots: Array<[string | undefined, XSchema]> = entries.map(({ schema }) => [
      undefined,
      schema,
    ]);
    const ids = new Set<string>();
    const visited = new WeakSet<object>();
    for (const [uri, schema] of [...Object.entries(resources), ...roots]) {
      if (
        typeof schema !== "object" ||
        !IsId(schema) ||
        URL.parse(schema.$id)?.href !== schema.$id ||
        (uri !== undefined && uri !== schema.$id) ||
        ids.has(schema.$id) ||
        "$dynamicRef" in schema ||
        "$recursiveRef" in schema ||
        Object.values(schema).some((value) => hasNestedScope(value, visited))
      ) {
        return undefined;
      }
      ids.add(schema.$id);
    }
    return {
      useUnevaluated: entries.some(({ schema }) => HasUnevaluated(resources, schema)),
      checks: entries.map(({ name, schema }) => ({
        name,
        schema,
        stack: Stack(resources, schema),
      })),
    };
  }
  const shared = {
    ...Intern({
      type: "object",
      properties: Object.fromEntries(entries.map(({ name, schema }) => [name, schema])),
    }),
    // Intern resolves source resources into local $defs references. The flattened
    // graph needs no legacy base-URI search for every compiled reference.
    $schema: "https://json-schema.org/draft/2020-12/schema",
  };
  // Intern puts boolean schemas behind refs, which makes TypeBox call a predicate
  // for every unknown key. Literal additionalProperties retains its native fast paths.
  for (const [key, definition] of Object.entries(shared.$defs)) {
    if (typeof definition !== "object" || !IsAdditionalProperties(definition)) {
      continue;
    }
    const rule = definition.additionalProperties;
    if (typeof rule === "object" && IsRef(rule)) {
      const target = shared.$defs[rule.$ref.slice("#/$defs/".length)];
      if (typeof target === "boolean") {
        shared.$defs[key] = Memory.Assign(definition, { additionalProperties: target });
      }
    }
  }
  const root = shared.$defs[shared.$ref.slice("#/$defs/".length)];
  if (!root || !IsProperties(root)) {
    throw new Error("Shared standalone checks require an object schema");
  }
  const stack = Stack({}, shared);
  return {
    useUnevaluated: HasUnevaluated({}, shared),
    checks: Object.entries(root.properties).map(([name, schema]) => ({ name, schema, stack })),
  };
}

export async function compileStandaloneValidators(
  entries: readonly StandaloneValidatorEntry[],
  options: StandaloneValidatorOptions = {},
): Promise<string> {
  const names = new Set<string>();
  const imports = new Set(options.imports ?? []);
  for (const { name } of entries) {
    if (!/^[A-Za-z_$][\w$]*$/.test(name) || names.has(name)) {
      throw new Error(`Invalid or duplicate standalone validator binding: ${name}`);
    }
    names.add(name);
  }
  const collect = (emitted: ReturnType<typeof emitStandaloneValidatorSource>): string => {
    for (const statement of emitted.imports) {
      imports.add(statement);
    }
    return emitted.source;
  };
  const stringEnumsOnly = entries.every(
    ({ schema, context }) => context === undefined && onlyStringUniqueItems(schema),
  );
  const optimizeFunctions = (source: string) =>
    stringEnumsOnly ? removeStringEnumHashing(source) : source;
  let checks: string[];
  const shared = options.shareSchemaFunctions ? sharedValidatorEntries(entries) : undefined;
  if (shared) {
    const { useUnevaluated, checks: sharedChecks } = shared;
    ResetUnique();
    ResetExternal();
    ResetFunctions();
    const context = new BuildContext(useUnevaluated);
    if (useUnevaluated) {
      imports.add(`import { CheckContext } from "typebox/schema";`);
    }
    const entryPoints = sharedChecks.map(({ name, schema, stack }) => {
      const expression = CreateFunction(stack, context, schema, "value");
      const check = useUnevaluated
        ? `value => { const context = new CheckContext(); return ${expression}; }`
        : `value => ${expression}`;
      return { name, expression: check };
    });
    checks = [
      collect(
        emitStandaloneValidatorSource(
          `{ ${entries.map(({ name }) => name).join(", ")} }`,
          optimizeFunctions(GetFunctions().join(";\n")),
          GetExternal().variables,
          `{ ${entryPoints.map(({ name, expression }) => `${name}: ${expression}`).join(", ")} }`,
          {
            ...options,
            externalIdentifier: GetExternal().identifier,
            moduleEntries: options.hoistSchemaFunctions ? entryPoints : undefined,
          },
        ),
      ),
    ];
  } else {
    checks = entries.map(({ name, schema, context }) => {
      const compiled = Build(context ?? {}, schema);
      if (compiled.UseUnevaluated()) {
        imports.add(`import { CheckContext } from "typebox/schema";`);
      }
      const check = compiled.UseUnevaluated()
        ? `value => { const context = new CheckContext(); return ${compiled.Entry()}; }`
        : `value => ${compiled.Entry()}`;
      const emitted = emitStandaloneValidatorSource(
        name,
        optimizeFunctions(compiled.Functions().join(";\n")),
        compiled.External().variables,
        check,
        { ...options, externalIdentifier: compiled.External().identifier },
      );
      return collect(emitted);
    });
  }
  const result = await build({
    stdin: {
      contents: [...imports, ...checks].join("\n"),
      resolveDir: options.resolveDir ?? process.cwd(),
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
    minifySyntax: true,
    minifyWhitespace: true,
    legalComments: "none",
  });
  const output = result.outputFiles[0]?.text;
  if (output === undefined) {
    throw new Error("Standalone validator build emitted no output");
  }
  const runtime = countWithoutReducerParameterWrites(output);
  assertStandaloneValidatorSource(runtime);
  return runtime;
}

function standaloneValidatorLicense(): string {
  const license = readFileSync(path.resolve(typeboxBuildRoot, "../license"), "utf8").trim();
  return `/*!\n${license}\n*/\n`;
}

export function standaloneValidatorHeader(
  command: string,
  options: {
    declaration?: boolean;
    lintRules?: readonly string[];
    additionalLintRules?: readonly string[];
  } = {},
): string {
  const marker = `// Generated by ${command}; do not edit.\n`;
  const rules = [
    ...(options.lintRules ?? [
      "eslint/no-unused-vars",
      "eslint/prefer-const",
      "eslint/no-unused-expressions",
      "eslint/no-implicit-coercion",
      "eslint/no-var",
    ]),
    ...(options.additionalLintRules ?? []),
  ];
  return options.declaration
    ? marker
    : `${marker}/* oxlint-disable ${rules.join(", ")} -- Generated TypeBox validators; canonical schema parity is tested. */\n${standaloneValidatorLicense()}`;
}
