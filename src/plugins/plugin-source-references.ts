import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { NodePath } from "@babel/traverse";
import type {
  CallExpression,
  ExportAllDeclaration,
  ExportNamedDeclaration,
  ImportDeclaration,
  Node,
  Program as BabelProgram,
} from "@babel/types";
import type { AnyNode, Program } from "acorn";
import { moduleResolve } from "import-meta-resolve";
import type { createJiti } from "jiti";
import { markPluginSourceAcquisitionError } from "./plugin-instance-error.js";

let parser: typeof import("acorn") | undefined;

function parse(...args: Parameters<typeof import("acorn").parse>): Program {
  if (!parser) {
    const entry = moduleResolve("acorn", new URL(import.meta.url), new Set(["node", "import"]));
    const loaded: typeof import("acorn") = createRequire(import.meta.url)(fileURLToPath(entry));
    parser = loaded;
  }
  return parser.parse(...args);
}

export function capturedPluginModuleUrl(
  filename: string,
  specifier: string,
  conditions: readonly string[],
): URL {
  const url = pathToFileURL(filename);
  if (
    !conditions.includes("require") &&
    (specifier.startsWith(".") || specifier.startsWith("file:") || path.isAbsolute(specifier))
  ) {
    const requested = new URL(specifier, url);
    url.search = requested.search;
    url.hash = requested.hash;
  }
  return url;
}

function isPackageMapError(error: unknown, code: string): error is Error & { url?: unknown } {
  return error instanceof Error && "code" in error && error.code === code;
}

export function resolvePluginPackageMapTarget(
  specifier: string,
  importer: string,
  conditions: readonly string[],
): URL | undefined {
  let selected: URL;
  try {
    selected = moduleResolve(specifier, pathToFileURL(importer), new Set(conditions));
  } catch (error) {
    if (conditions.includes("bun") && isPackageMapError(error, "ERR_INVALID_PACKAGE_TARGET")) {
      return undefined;
    }
    if (!isPackageMapError(error, "ERR_MODULE_NOT_FOUND")) {
      throw error;
    }
    if (typeof error.url !== "string") {
      return undefined;
    }
    selected = new URL(error.url);
  }
  return selected.protocol === "file:" ? selected : undefined;
}

export function createPluginPackageMapReferences() {
  const missingTargets = new Set<string>();
  const recordMissingTarget = (filename: string) => {
    missingTargets.add(path.resolve(filename));
  };
  return {
    recordMissingTarget,
    hasMissingTarget: (filename: string) => missingTargets.has(path.resolve(filename)),
    resolveReference(specifier: string, importer: string, conditions: readonly string[]) {
      try {
        return moduleResolve(specifier, pathToFileURL(importer), new Set(conditions)).href;
      } catch (error) {
        if (isPackageMapError(error, "ERR_MODULE_NOT_FOUND") && typeof error.url === "string") {
          const target = new URL(error.url);
          if (target.protocol === "file:") {
            recordMissingTarget(fileURLToPath(target));
          }
        }
        return undefined;
      }
    },
  };
}

type StaticStringNode = {
  type: string;
  value?: unknown;
  expressions?: readonly unknown[];
  quasis?: readonly { value: { cooked?: string | null } }[];
};

function staticString(node: StaticStringNode | null | undefined): string | undefined {
  if (
    (node?.type === "Literal" || node?.type === "StringLiteral") &&
    typeof node.value === "string"
  ) {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions?.length === 0) {
    return node.quasis?.[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

function isAssignmentTarget(target: NodePath): boolean {
  let child = target;
  for (let parent = target.parentPath; parent?.node; parent = parent.parentPath) {
    switch (parent.node.type) {
      case "AssignmentExpression":
      case "AssignmentPattern":
      case "ForInStatement":
      case "ForOfStatement":
        return child.key === "left";
      case "UpdateExpression":
        return true;
      case "ObjectProperty":
        if (child.key !== "value") {
          return false;
        }
        break;
      case "ArrayPattern":
      case "ObjectPattern":
      case "RestElement":
        break;
      default:
        return false;
    }
    child = parent;
  }
  return false;
}

function unwrapReferenceArgument(input: NodePath | undefined) {
  let argument = input;
  while (
    argument?.isTSAsExpression() ||
    argument?.isTSTypeAssertion() ||
    argument?.isTSNonNullExpression() ||
    argument?.isTSSatisfiesExpression() ||
    argument?.isTSInstantiationExpression()
  ) {
    argument = argument.get("expression");
  }
  return argument;
}

export function inspectPluginTypeScriptExecutionFacts(
  source: string,
  sourceText: string,
  resolver: ReturnType<typeof createJiti>,
): {
  hasComputedImport: boolean;
  staticImports: Array<{ specifier: string; sideEffect: boolean }>;
} {
  let hasComputedImport = false;
  const staticImports = new Map<string, boolean>();
  const recordStaticImport = (specifier: string, sideEffect: boolean) => {
    staticImports.set(specifier, (staticImports.get(specifier) ?? false) || sideEffect);
  };
  resolver.transform({
    source: sourceText,
    filename: source,
    ts: true,
    async: true,
    babel: {
      plugins: [
        {
          pre(file: { path: NodePath<BabelProgram> }) {
            file.path.traverse({
              "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(
                declaration: NodePath<
                  ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration
                >,
              ) {
                const specifier = staticString(declaration.node.source);
                if (specifier !== undefined) {
                  recordStaticImport(
                    specifier,
                    declaration.isImportDeclaration() && declaration.node.specifiers.length === 0,
                  );
                }
              },
              ImportExpression(expression) {
                if (staticString(expression.get("source").node) === undefined) {
                  hasComputedImport = true;
                }
              },
              CallExpression(call) {
                const args = call.get("arguments");
                if (
                  call.get("callee").node?.type === "Import" &&
                  staticString(unwrapReferenceArgument(args[0])?.node) === undefined
                ) {
                  hasComputedImport = true;
                }
              },
            });
          },
        },
      ],
    },
  });
  return {
    hasComputedImport,
    staticImports: [...staticImports].map(([specifier, sideEffect]) => ({
      specifier: copySourceReference(specifier),
      sideEffect,
    })),
  };
}

function isCurrentFileRequire(call: NodePath<CallExpression>): boolean {
  const callee = call.get("callee");
  const reference =
    callee.isMemberExpression() &&
    !callee.node.computed &&
    callee.get("property").isIdentifier({ name: "resolve" })
      ? callee.get("object")
      : callee;
  let init: NodePath<Node | null> = reference;
  if (reference.isIdentifier() && reference.node.name) {
    const binding = reference.scope.getBinding(reference.node.name);
    if (!binding?.constant || !binding.path.isVariableDeclarator()) {
      return false;
    }
    init = binding.path.get("init");
  }
  if (!init.isCallExpression()) {
    return false;
  }
  const args = init.get("arguments");
  const anchor = args.length === 1 ? args[0] : undefined;
  if (
    !anchor ||
    !(
      (anchor.isMemberExpression() &&
        !anchor.node.computed &&
        anchor.get("object").node?.type === "MetaProperty" &&
        anchor.matchesPattern("import.meta.url")) ||
      (anchor.node?.type === "Identifier" &&
        anchor.node.name === "__filename" &&
        !anchor.scope.getBinding("__filename"))
    )
  ) {
    return false;
  }
  const factory = init.get("callee");
  return ["module", "node:module"].some(
    (source) =>
      factory.referencesImport(source, "createRequire") ||
      (factory.isMemberExpression() &&
        !factory.node.computed &&
        factory.get("property").isIdentifier({ name: "createRequire" }) &&
        factory.get("object").referencesImport(source, "default")),
  );
}

const TRANSFORMED_REFERENCE_NAMES = new Set([
  "createRequire",
  "URL",
  "readFile",
  "readFileSync",
  "createReadStream",
  "join",
  "resolve",
  "require",
  "jitiImport",
  "jitiESMResolve",
  "__dirname",
]);

function* sourceChildren(node: AnyNode): Generator<AnyNode> {
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child === "object" && "type" in child) {
        // SAFETY: Child fields and arrays come from the same Acorn tree.
        yield child as AnyNode;
      }
    }
  }
}

function parseNativePluginJavaScript(source: string, sourceText: string): Program | undefined {
  if (!/\.[cm]?js$/.test(source)) {
    return undefined;
  }
  let tree: Program;
  try {
    tree = parse(sourceText, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowAwaitOutsideFunction: true,
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  const needsTransform = (
    node: AnyNode,
    exportedDeclaration = false,
    parent?: AnyNode,
    grandparent?: AnyNode,
  ): boolean => {
    if (node.type === "MetaProperty") {
      if (
        node.meta.name !== "import" ||
        node.property.name !== "meta" ||
        parent?.type !== "MemberExpression" ||
        parent.object !== node ||
        parent.computed ||
        parent.property.type !== "Identifier" ||
        parent.property.name !== "url"
      ) {
        return true;
      }
      return !(
        grandparent?.type === "ArrayExpression" ||
        (grandparent?.type === "ReturnStatement" && grandparent.argument === parent) ||
        (grandparent?.type === "NewExpression" &&
          grandparent.callee.type === "Identifier" &&
          grandparent.callee.name === "URL" &&
          grandparent.arguments.length === 2 &&
          grandparent.arguments[1] === parent)
      );
    }
    if (
      node.type === "VariableDeclaration" &&
      (node.kind === "using" || node.kind === "await using")
    ) {
      return true;
    }
    if (
      (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
      node.left.type !== "VariableDeclaration"
    ) {
      return true;
    }
    const exported =
      node.type === "ExportSpecifier" || node.type === "ExportAllDeclaration"
        ? node.exported
        : undefined;
    if (
      (exported?.type === "Identifier" ? exported.name : staticString(exported)) === "__esModule" ||
      (exportedDeclaration && node.type === "Identifier" && node.name === "__esModule")
    ) {
      return true;
    }
    if (node.type === "Identifier" && (node.name === "require" || node.name === "__dirname")) {
      return true;
    }
    if (
      node.type === "ImportExpression" &&
      (node.source.type !== "Literal" ||
        typeof node.source.value !== "string" ||
        node.options != null)
    ) {
      return true;
    }
    if (node.type === "ImportDeclaration") {
      if (node.source.value === "module" || node.source.value === "node:module") {
        return true;
      }
      for (const specifier of node.specifiers) {
        const imported =
          specifier.type === "ImportSpecifier"
            ? specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : staticString(specifier.imported)
            : undefined;
        if (
          TRANSFORMED_REFERENCE_NAMES.has(specifier.local.name) ||
          (imported !== undefined && TRANSFORMED_REFERENCE_NAMES.has(imported))
        ) {
          return true;
        }
      }
    }
    for (const child of sourceChildren(node)) {
      if (
        needsTransform(
          child,
          exportedDeclaration ||
            (node.type === "ExportNamedDeclaration" && child === node.declaration),
          node,
          parent,
        )
      ) {
        return true;
      }
    }
    return false;
  };
  return needsTransform(tree) ? undefined : tree;
}

function parseTransformedPluginSource(source: string, code: string): Program {
  try {
    return parse(code, {
      ecmaVersion: "latest",
      allowImportExportEverywhere: true,
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw markPluginSourceAcquisitionError(
      new SyntaxError(`${source}: could not parse transformed source: ${error.message}`, {
        cause: error,
      }),
    );
  }
}

function copySourceReference(value: string): string {
  return Buffer.from(value, "utf16le").toString("utf16le");
}

export function visitPluginSourceReferences(
  source: string,
  sourceText: string,
  getResolver: () => ReturnType<typeof createJiti>,
  onReference: (reference: string, kind: "asset" | "import" | "require") => void,
): ReadonlySet<string> {
  const visitReference: typeof onReference = (reference, kind) =>
    onReference(copySourceReference(reference), kind);
  const authoredStaticImports = new Set<string>();
  const visitDirectoryAsset = (name: string, parts: readonly (string | undefined)[]) => {
    if (
      (name === "join" || name === "resolve") &&
      parts.length > 0 &&
      parts.every((part) => part !== undefined) &&
      (name === "join" || !parts.some((part) => path.isAbsolute(part)))
    ) {
      visitReference(path.join(".", ...parts), "asset");
    }
  };
  const tree =
    parseNativePluginJavaScript(source, sourceText) ??
    parseTransformedPluginSource(
      source,
      getResolver().transform({
        source: sourceText,
        filename: source,
        ts: /\.[cm]?tsx?$/.test(source),
        async: true,
        babel: {
          plugins: [
            {
              pre(file: { path: NodePath<BabelProgram> }) {
                file.path.traverse({
                  "ImportDeclaration|ExportNamedDeclaration"(
                    declaration: NodePath<ImportDeclaration | ExportNamedDeclaration>,
                  ) {
                    const node = declaration.node;
                    if (
                      node.source &&
                      (node.type === "ImportDeclaration" ? node.importKind : node.exportKind) !==
                        "type" &&
                      node.specifiers.length > 0 &&
                      node.specifiers.every(
                        (specifier) =>
                          (specifier.type === "ImportSpecifier" &&
                            specifier.importKind === "type") ||
                          (specifier.type === "ExportSpecifier" && specifier.exportKind === "type"),
                      )
                    ) {
                      authoredStaticImports.add(copySourceReference(node.source.value));
                    }
                  },
                  MemberExpression(member) {
                    if (
                      member.get("object").node?.type === "MetaProperty" &&
                      isAssignmentTarget(member)
                    ) {
                      member.replaceWith({ type: "Identifier", name: "importMetaTarget" });
                    }
                  },
                  CallExpression(call) {
                    const args = call.get("arguments");
                    if (unwrapReferenceArgument(args[0])?.matchesPattern("import.meta.dirname")) {
                      const callee = call.get("callee");
                      const member = callee.isMemberExpression() ? callee.get("property") : callee;
                      const name =
                        ["join", "resolve"].find((method) =>
                          ["path", "node:path"].some((moduleName) =>
                            callee.referencesImport(moduleName, method),
                          ),
                        ) ??
                        (member.isIdentifier() ? member.node.name : undefined) ??
                        "";
                      visitDirectoryAsset(
                        name,
                        args
                          .slice(1)
                          .map((arg) => staticString(unwrapReferenceArgument(arg)?.node)),
                      );
                    }
                    const argument = unwrapReferenceArgument(
                      args.length === 1 ? args[0] : undefined,
                    );
                    const specifier = staticString(argument?.node);
                    if (specifier !== undefined && isCurrentFileRequire(call)) {
                      visitReference(specifier, "require");
                    }
                  },
                });
              },
              visitor: {
                "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(
                  declaration: NodePath<
                    ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration
                  >,
                ) {
                  if (declaration.node.source) {
                    authoredStaticImports.add(copySourceReference(declaration.node.source.value));
                  }
                },
              },
            },
          ],
        },
      }),
    );
  const staticImports = new Set<string>();
  for (const statement of tree.body) {
    if (
      (statement.type === "ImportDeclaration" ||
        statement.type === "ExportNamedDeclaration" ||
        statement.type === "ExportAllDeclaration") &&
      statement.source
    ) {
      const reference = staticString(statement.source);
      if (reference !== undefined && !staticImports.has(reference)) {
        const owned = copySourceReference(reference);
        staticImports.add(owned);
        authoredStaticImports.add(owned);
      }
    }
  }
  for (const reference of staticImports) {
    onReference(reference, "import");
  }
  const visit = (node: AnyNode, discardedResult = false) => {
    if (node.type === "ImportExpression") {
      const reference = staticString(node.source);
      if (reference !== undefined) {
        visitReference(reference, "import");
      }
    }
    if (node.type === "CallExpression" || node.type === "NewExpression") {
      const { callee: call, arguments: args } = node;
      const callee = call.type === "SequenceExpression" ? call.expressions.at(-1)! : call;
      const member = callee.type === "MemberExpression" ? callee.property : callee;
      const name = member.type === "Identifier" ? member.name : "";
      const module =
        callee.type === "Identifier"
          ? ["require", "jitiImport", "jitiESMResolve"].includes(name)
          : callee.type === "MemberExpression" &&
            callee.object.type === "Identifier" &&
            callee.object.name === "require" &&
            name === "resolve";
      const asset =
        (node.type === "NewExpression" && name === "URL" && !discardedResult) ||
        ["readFile", "readFileSync", "createReadStream"].includes(name);
      const reference = staticString(args[0]);
      if ((module || asset) && reference !== undefined) {
        visitReference(
          reference,
          module ? (name === "require" || name === "resolve" ? "require" : "import") : "asset",
        );
      }
      if (
        callee.type === "MemberExpression" &&
        args[0]?.type === "Identifier" &&
        args[0].name === "__dirname"
      ) {
        visitDirectoryAsset(name, args.slice(1).map(staticString));
      }
    }
    for (const child of sourceChildren(node)) {
      const discardedChild =
        (node.type === "ExpressionStatement" && child === node.expression) ||
        (discardedResult && node.type === "MemberExpression" && child === node.object);
      visit(child, discardedChild);
    }
  };
  visit(tree);
  return authoredStaticImports;
}
