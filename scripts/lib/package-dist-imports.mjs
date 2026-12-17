import { createRequire } from "node:module";
import path from "node:path";
import { visitJavaScriptStatements } from "./javascript-statements.mjs";
const JS_FILE_RE = /\.(?:cjs|js|mjs)$/u;
const TS_FILE_RE = /\.(?:cts|ts|mts)$/u;
const CONTROL_UI_ROOT = "dist/control-ui/";
const require = createRequire(import.meta.url);

export function preparePackageDistJavaScript(file, source) {
  return TS_FILE_RE.test(file)
    ? require("esbuild").transformSync(source, {
        loader: "ts",
        target: "esnext",
        sourcefile: file,
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      }).code
    : source;
}

function normalizePackagePath(value) {
  return value.replace(/\\/gu, "/").replace(/^package\//u, "");
}

function stripSpecifierSuffix(value) {
  return value.replace(/[?#].*$/u, "");
}

function mayContainImportEdge(source) {
  return (
    source.includes("import") ||
    source.includes("export") ||
    source.includes("require") ||
    source.includes("URL") ||
    source.includes("\\u")
  );
}

function hasRuntimeFileExtension(value, includeTypeScript) {
  const file = path.posix.basename(stripSpecifierSuffix(value));
  return /\.(?:cjs|js|mjs|exe)$/u.test(file) || (includeTypeScript && TS_FILE_RE.test(file));
}

function literal(node) {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return node?.type === "TemplateLiteral" && node.expressions.length === 0
    ? node.quasis[0].value.cooked
    : undefined;
}

function packageJsonsFor(params, files) {
  return (
    params.packageJsons ??
    new Map(
      files
        .filter((file) => params.readText && path.posix.basename(file) === "package.json")
        .map((file) => [file, params.readText(file)]),
    )
  );
}

function sourceTypeFor(importerPath, packageJsons) {
  if (/\.(?:cjs|cts)$/u.test(importerPath)) {
    return "script";
  }
  if (/\.(?:mjs|mts)$/u.test(importerPath)) {
    return "module";
  }
  let directory = path.posix.dirname(importerPath);
  while (true) {
    const manifest = packageJsons.get(path.posix.join(directory, "package.json"));
    if (manifest !== undefined) {
      const type = JSON.parse(manifest).type;
      return type === "module" ? "module" : type === "commonjs" ? "script" : undefined;
    }
    if (directory === "." || directory === "/") {
      return undefined;
    }
    directory = path.posix.dirname(directory);
  }
}

export function resolvePackageDistCommonJs(importedPath, fileSet, packageJsons) {
  const extensions = ["", ".js", ".json", ".node"];
  const loadFile = (target) =>
    extensions.map((extension) => target + extension).find((file) => fileSet.has(file));
  const loadIndex = (directory) =>
    extensions
      .slice(1)
      .map((extension) => path.posix.join(directory, "index" + extension))
      .find((file) => fileSet.has(file));
  const file = !importedPath.endsWith("/") && loadFile(importedPath);
  if (file) {
    return file;
  }
  const manifest = packageJsons.get(path.posix.join(importedPath, "package.json"));
  const main = manifest === undefined ? undefined : JSON.parse(manifest).main;
  if (typeof main === "string" && main) {
    const target = path.posix.join(importedPath, main);
    const entry = loadFile(target) ?? loadIndex(target);
    if (entry) {
      return entry;
    }
  }
  return loadIndex(importedPath);
}

function appendImportEdges(
  source,
  importerPath,
  imports,
  sourceType,
  includeTypeScript,
  onStaticImport,
  onLiteralCall,
  onImportOccurrence,
  onDependencyHints,
  controlUiImports,
) {
  const occurrences = onImportOccurrence ? [] : undefined;
  // A failed script probe can be retried as a module; do not publish it twice.
  const notifications = onStaticImport || onLiteralCall ? [] : undefined;
  const dependencyHints = onDependencyHints ? new Set() : undefined;
  const visitAllStatements = onLiteralCall || onDependencyHints;
  function visit(node) {
    if (node.type === "Identifier" || node.type === "Literal" || node.type === "TemplateElement") {
      return;
    }
    if ((onLiteralCall || dependencyHints) && node.type === "CallExpression") {
      const argument = literal(node.arguments[0]);
      if (argument?.startsWith(".")) {
        if (onLiteralCall) {
          notifications.push([onLiteralCall, argument]);
        }
        dependencyHints?.add(argument);
      }
    }
    let kind;
    let specifier;
    let occurrenceKind;
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportExpression"
    ) {
      specifier = literal(node.source);
      if (node.source) {
        occurrenceKind =
          node.type === "ImportExpression"
            ? "dynamic-import"
            : node.type === "ImportDeclaration"
              ? "static-import"
              : "static-export";
      }
      if (node.source?.type === "Literal" && typeof node.source.value === "string") {
        if (onStaticImport) {
          notifications.push([onStaticImport, node.source.value]);
        }
        dependencyHints?.add(node.source.value);
      }
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require"
    ) {
      kind = "require";
      occurrenceKind = "require";
      specifier = literal(node.arguments[0]);
    } else if (
      node.type === "NewExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "URL" &&
      node.arguments.length >= 2
    ) {
      const base = node.arguments[1];
      if (
        base.type === "MemberExpression" &&
        !base.computed &&
        base.property.type === "Identifier" &&
        base.property.name === "url" &&
        base.object.type === "MetaProperty" &&
        base.object.meta.name === "import" &&
        base.object.property.name === "meta"
      ) {
        kind = "import-meta-url";
        occurrenceKind = "import-meta-url";
        specifier = literal(node.arguments[0]);
      }
    }
    let packageEdge;
    if (
      specifier?.startsWith(".") &&
      (kind !== "import-meta-url" || hasRuntimeFileExtension(specifier, includeTypeScript))
    ) {
      let importedPath = path.posix.normalize(
        path.posix.join(
          path.posix.dirname(importerPath),
          kind === "require" ? specifier : stripSpecifierSuffix(specifier),
        ),
      );
      if (kind === undefined && importerPath.startsWith(CONTROL_UI_ROOT)) {
        importedPath = controlUiImports.get(importedPath) ?? importedPath;
      }
      const stagedNativeUrl =
        kind === "import-meta-url" &&
        importerPath === "dist/managed-handoff-runtime.mjs" &&
        (importedPath === "dist/node_modules/@openclaw/proc-safe/dist/identity.js" ||
          importedPath === "dist/proc-safe-native.node");
      if (!stagedNativeUrl && (kind !== "import-meta-url" || importedPath.startsWith("dist/"))) {
        imports.push({ importerPath, importedPath, ...(kind === "require" ? { kind } : {}) });
        packageEdge = importedPath;
      }
    }
    if (occurrenceKind && occurrences) {
      occurrences.push({
        importerPath,
        kind: occurrenceKind,
        start: node.start,
        end: node.end,
        ...(specifier === undefined ? {} : { specifier }),
        ...(packageEdge === undefined ? {} : { importedPath: packageEdge }),
      });
    }
    for (const key in node) {
      const value = node[key];
      if (!value || typeof value !== "object") {
        continue;
      }
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child.type === "string") {
            visit(child);
          }
        }
      } else if (typeof value.type === "string") {
        visit(value);
      }
    }
  }
  const scan = (type) =>
    visitJavaScriptStatements(
      source,
      { sourceType: type, allowReturnOutsideFunction: true },
      (statements) => {
        for (const statement of statements) {
          if (
            visitAllStatements ||
            mayContainImportEdge(source.slice(statement.start, statement.end))
          ) {
            visit(statement);
          }
        }
      },
    );
  if (sourceType) {
    scan(sourceType);
  } else {
    const start = imports.length;
    try {
      scan("script");
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      imports.length = start;
      if (occurrences) {
        occurrences.length = 0;
      }
      if (notifications) {
        notifications.length = 0;
      }
      dependencyHints?.clear();
      scan("module");
    }
  }
  if (notifications) {
    for (const [notify, specifier] of notifications) {
      notify(specifier);
    }
  }
  for (const occurrence of occurrences ?? []) {
    onImportOccurrence(occurrence);
  }
  if (dependencyHints) {
    onDependencyHints(dependencyHints);
  }
}

export function collectPackageDistImportErrors(params) {
  const files = [...new Set(params.files.map(normalizePackagePath))];
  const fileSet = new Set(files);
  const errors = [];
  const packageJsons = packageJsonsFor(params, files);
  const imports =
    params.imports ?? collectPackageDistImports({ files, readText: params.readText, packageJsons });

  for (const { importerPath, importedPath, kind } of imports) {
    const found =
      kind === "require"
        ? resolvePackageDistCommonJs(importedPath, fileSet, packageJsons) !== undefined
        : fileSet.has(importedPath);
    if (!found) {
      errors.push(`${importerPath} imports missing ${importedPath}`);
    }
  }

  return errors;
}

export function collectPackageDistImports(params) {
  const files =
    params.files.length === 1
      ? [normalizePackagePath(params.files[0])]
      : [...new Set(params.files.map(normalizePackagePath))].toSorted((left, right) =>
          left.localeCompare(right),
        );
  const imports = [];
  const packageJsons = packageJsonsFor(params, files);
  const controlUiImports = new Map();
  const controlUiIndex = `${CONTROL_UI_ROOT}index.html`;
  if (files.includes(controlUiIndex)) {
    const encoded = /<script\b[^>]*\btype="importmap"[^>]*>([\s\S]*?)<\/script>/iu.exec(
      params.readText(controlUiIndex),
    );
    for (const [alias, target] of Object.entries(JSON.parse(encoded?.[1] ?? "{}").imports ?? {})) {
      if (!alias.startsWith("./") || typeof target !== "string" || !target.startsWith("./")) {
        throw new Error("Unsupported Control UI package import-map entry");
      }
      const importedPath = path.posix.join(CONTROL_UI_ROOT, target);
      controlUiImports.set(path.posix.join(CONTROL_UI_ROOT, alias), importedPath);
      imports.push({ importerPath: controlUiIndex, importedPath });
    }
  }

  for (const importerPath of files) {
    if (
      (!JS_FILE_RE.test(importerPath) &&
        !(params.includeTypeScript && TS_FILE_RE.test(importerPath))) ||
      /(?:^|\/)node_modules\//u.test(importerPath)
    ) {
      continue;
    }
    const source = preparePackageDistJavaScript(importerPath, params.readText(importerPath));
    appendImportEdges(
      source,
      importerPath,
      imports,
      sourceTypeFor(importerPath, packageJsons),
      params.includeTypeScript,
      params.onStaticImport,
      params.onLiteralCall,
      params.onImportOccurrence,
      params.onDependencyHints,
      controlUiImports,
    );
  }

  return imports;
}
