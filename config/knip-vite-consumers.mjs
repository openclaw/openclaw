import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import { listDirectoryTreeStrictSync } from "../src/infra/directory-walk.ts";

function solidLazyConsumerEdges(files) {
  const modules = new Map();
  const loaders = new Map();
  const edges = new Map();
  const runtimeReference = (reference) => !reference.findParent((parent) => parent.isTSType());
  const add = (target, name) => {
    if (!target || !/^[A-Za-z_$][\w$]*$/u.test(name)) {
      return;
    }
    const names = edges.get(target) ?? new Set();
    names.add(name);
    edges.set(target, names);
  };
  const solidLazy = (call) => {
    const callee = call.get("callee");
    if (!callee.isIdentifier() || !callee.referencesImport("solid-js", "lazy")) {
      return false;
    }
    const binding = callee.scope.getBinding(callee.node.name);
    return (
      binding?.constant &&
      binding.path.node.importKind !== "type" &&
      binding.path.parentPath.node.importKind !== "type"
    );
  };
  const importTarget = (node, file) =>
    node?.type === "ImportExpression" &&
    node.source.type === "StringLiteral" &&
    node.source.value.startsWith(".")
      ? path.resolve(path.dirname(file), node.source.value)
      : undefined;
  const factoryTarget = (factory, file) => {
    if (!factory?.isArrowFunctionExpression() && !factory?.isFunctionExpression()) {
      return undefined;
    }
    let returned = factory.get("body");
    if (returned.isBlockStatement()) {
      const statements = returned.get("body");
      const returns = statements.filter((statement) => statement.isReturnStatement());
      if (
        returns.length !== 1 ||
        statements.some(
          (statement) => !statement.isVariableDeclaration() && !statement.isReturnStatement(),
        )
      ) {
        return undefined;
      }
      returned = returns[0].get("argument");
    }
    if (returned.isAwaitExpression()) {
      returned = returned.get("argument");
    }
    const direct = importTarget(returned.node, file);
    if (direct || !returned.isIdentifier()) {
      return direct;
    }
    const binding = returned.scope.getBinding(returned.node.name);
    if (
      !binding?.constant ||
      !binding.path.isVariableDeclarator() ||
      !binding.path.parentPath.isVariableDeclaration({ kind: "const" })
    ) {
      return undefined;
    }
    const { id } = binding.path.node;
    const init = binding.path.get("init");
    const call = init.isAwaitExpression() ? init.get("argument") : undefined;
    if (
      id.type !== "ArrayPattern" ||
      !call?.isCallExpression() ||
      !call.get("callee").isMemberExpression({ computed: false }) ||
      !call.get("callee").matchesPattern("Promise.all") ||
      binding.path.scope.getBinding("Promise") ||
      !call.get("arguments.0").isArrayExpression() ||
      call.node.arguments[0].elements.some((element) => element?.type === "SpreadElement")
    ) {
      return undefined;
    }
    const index = id.elements.indexOf(binding.identifier);
    return importTarget(call.node.arguments[0].elements[index], file);
  };
  for (const [file, source] of files) {
    const ast = parse(source, {
      sourceType: "module",
      plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
      createImportExpressions: true,
    });
    traverse(ast, {
      Program(program) {
        modules.set(file, { ast, scope: program.scope });
      },
      VariableDeclarator(declaration) {
        const init = declaration.get("init");
        if (!declaration.get("id").isIdentifier() || !init.isCallExpression() || !solidLazy(init)) {
          return;
        }
        const binding = declaration.scope.getBinding(declaration.node.id.name);
        const target = factoryTarget(init.get("arguments.0"), file);
        if (binding?.constant && target) {
          loaders.set(binding, target);
        }
      },
    });
  }
  const loaderTarget = (identifier, file) => {
    if (!identifier.isIdentifier()) {
      return undefined;
    }
    const binding = identifier.scope.getBinding(identifier.node.name);
    if (!binding?.constant) {
      return undefined;
    }
    if (loaders.has(binding)) {
      return loaders.get(binding);
    }
    if (
      !binding.path.isImportSpecifier() ||
      binding.path.node.importKind === "type" ||
      binding.path.parentPath.node.importKind === "type" ||
      binding.path.node.imported.type !== "Identifier"
    ) {
      return undefined;
    }
    const imported = modules.get(
      path.resolve(path.dirname(file), binding.path.parentPath.node.source.value),
    );
    const name = binding.path.node.imported.name;
    for (const statement of imported?.ast.program.body ?? []) {
      if (
        statement.type !== "ExportNamedDeclaration" ||
        statement.source ||
        statement.exportKind === "type"
      ) {
        continue;
      }
      if (statement.declaration?.type === "VariableDeclaration") {
        for (const declaration of statement.declaration.declarations) {
          if (declaration.id.type === "Identifier" && declaration.id.name === name) {
            return loaders.get(imported.scope.getBinding(name));
          }
        }
      }
      for (const specifier of statement.specifiers) {
        if (
          specifier.type === "ExportSpecifier" &&
          specifier.exportKind !== "type" &&
          specifier.exported.type === "Identifier" &&
          specifier.exported.name === name &&
          specifier.local.type === "Identifier"
        ) {
          return loaders.get(imported.scope.getBinding(specifier.local.name));
        }
      }
    }
    return undefined;
  };
  const preloadTarget = (member, file) =>
    member.isMemberExpression({ computed: false }) &&
    member.get("property").isIdentifier({ name: "preload" })
      ? loaderTarget(member.get("object"), file)
      : undefined;
  const memberRead = (member) => {
    let target = member;
    for (let parent = target.parentPath; parent; parent = target.parentPath) {
      if (
        (parent.isObjectProperty() &&
          parent.parentPath.isObjectPattern() &&
          target.key === "value") ||
        parent.isObjectPattern() ||
        parent.isArrayPattern() ||
        (parent.isRestElement() && target.key === "argument") ||
        (parent.isAssignmentPattern() && target.key === "left")
      ) {
        target = parent;
        continue;
      }
      break;
    }
    const parent = target.parentPath;
    if (parent?.isAssignmentExpression() && target.key === "left") {
      return parent.node.operator !== "=";
    }
    if ((parent?.isForInStatement() || parent?.isForOfStatement()) && target.key === "left") {
      return false;
    }
    return !parent?.isUnaryExpression({ operator: "delete" });
  };
  const addMembers = (binding, target) => {
    if (!binding?.constant) {
      return;
    }
    for (const reference of binding.referencePaths.filter(runtimeReference)) {
      const member = reference.parentPath;
      if (
        member.isMemberExpression({ computed: false }) &&
        member.node.object === reference.node &&
        member.get("property").isIdentifier() &&
        memberRead(member)
      ) {
        add(target, member.node.property.name);
      }
    }
  };
  for (const [file, { ast }] of modules) {
    traverse(ast, {
      CallExpression(call) {
        if (solidLazy(call)) {
          const factory = call.get("arguments.0");
          const target = factoryTarget(factory, file) ?? preloadTarget(factory, file);
          const options = call.node.arguments[1];
          const properties = options?.type === "ObjectExpression" ? options.properties : [];
          const selected = properties.every(
            (property) => property.type === "ObjectProperty" && !property.computed,
          )
            ? properties.findLast(
                (property) =>
                  (property.key.type === "Identifier" && property.key.name === "export") ||
                  (property.key.type === "StringLiteral" && property.key.value === "export"),
              )
            : undefined;
          if (selected?.value.type === "StringLiteral") {
            add(target, selected.value.value);
          }
          return;
        }
        const callee = call.get("callee");
        if (
          !callee.isMemberExpression({ computed: false }) ||
          !callee.get("property").isIdentifier({ name: "then" })
        ) {
          return;
        }
        const promise = callee.get("object");
        const target = promise.isCallExpression()
          ? preloadTarget(promise.get("callee"), file)
          : undefined;
        const callback = call.get("arguments.0");
        if (
          !target ||
          (!callback?.isArrowFunctionExpression() && !callback?.isFunctionExpression())
        ) {
          return;
        }
        const parameter = callback.node.params[0];
        if (parameter?.type === "Identifier") {
          addMembers(callback.scope.getBinding(parameter.name), target);
        } else if (parameter?.type === "ObjectPattern") {
          for (const property of parameter.properties) {
            if (
              property.type !== "ObjectProperty" ||
              property.computed ||
              property.key.type !== "Identifier" ||
              property.value.type !== "Identifier"
            ) {
              continue;
            }
            const binding = callback.scope.getBinding(property.value.name);
            if (binding?.constant && binding.referencePaths.some(runtimeReference)) {
              add(target, property.key.name);
            }
          }
        }
      },
      VariableDeclarator(declaration) {
        const init = declaration.get("init");
        if (!declaration.get("id").isIdentifier() || !init.isAwaitExpression()) {
          return;
        }
        const promise = init.get("argument");
        const target = promise.isCallExpression()
          ? preloadTarget(promise.get("callee"), file)
          : undefined;
        if (target) {
          addMembers(declaration.scope.getBinding(declaration.node.id.name), target);
        }
      },
    });
  }
  return edges;
}

/**
 * @param {string} source
 * @param {string} filePath
 * @returns {string}
 */
export function compileViteConfigConsumers(source, filePath) {
  // Vite config is excluded from Knip's production graph. Model its real
  // runnerImport property reads here without disabling Vite's alias discovery.
  const imports = [];
  const controlUiVitePath = path.resolve("ui/vite.config.ts");
  const controlUiViteSource = fs.readFileSync(controlUiVitePath, "utf8");
  const controlUiChunkingPath = path.resolve("ui/config/control-ui-chunking.ts");
  // The script-export pass deliberately excludes the UI workspace. Preserve
  // imports from the build configs without pulling the UI source tree into it.
  for (const [configPath, configSource] of [
    [controlUiVitePath, controlUiViteSource],
    [controlUiChunkingPath, fs.readFileSync(controlUiChunkingPath, "utf8")],
  ]) {
    for (const [, names, specifier] of configSource.matchAll(
      /^\s*import\s*\{([^}]+)\}\s*from\s*["']((?:\.\.\/)+scripts\/[^"'\r\n]+)["'];?/gmu,
    )) {
      const target = path.resolve(path.dirname(configPath), specifier);
      const relative = path
        .relative(path.dirname(path.resolve(filePath)), target)
        .replaceAll("\\", "/");
      imports.push(`import {${names}} from ${JSON.stringify(relative)};`);
    }
  }
  for (const [sourcePath, moduleSpecifier] of [
    ["ui/vite.config.ts", "./src/app-route-paths.ts"],
    ["ui/config/control-ui-locales.ts", "../../scripts/lib/control-ui-i18n-catalog.ts"],
  ]) {
    const vitePath = path.resolve(sourcePath);
    const viteSource =
      vitePath === controlUiVitePath ? controlUiViteSource : fs.readFileSync(vitePath, "utf8");
    for (const [, alias, specifier] of viteSource.matchAll(
      /\bconst\s+\{\s*module(?:\s*:\s*(\w+))?(?:\s*,\s*dependencies(?:\s*:\s*\w+)?)?\s*\}\s*=\s*await\s+runnerImport<\s*typeof import\("([^"\r\n]+)"\)\s*>/gu,
    )) {
      if (specifier !== moduleSpecifier) {
        continue;
      }
      const binding = alias ?? "module";
      const members = new Set(
        [...viteSource.matchAll(new RegExp(`\\b${binding}\\.(\\w+)`, "gu"))].flatMap(
          ([, member]) => (member ? [member] : []),
        ),
      );
      if (members.size === 0) {
        continue;
      }
      const target = path.resolve(path.dirname(vitePath), specifier);
      const relative = path
        .relative(path.dirname(path.resolve(filePath)), target)
        .replaceAll("\\", "/");
      const names = [...members].map(
        (name, index) => `${name} as __vite${imports.length}_${index}`,
      );
      imports.push(`import { ${names.join(", ")} } from ${JSON.stringify(relative)};`);
    }
  }
  const lazySources = new Map();
  for (const { dirent, relativePath } of listDirectoryTreeStrictSync("ui/src")) {
    if (!dirent.isFile() || !/\.tsx?$/u.test(relativePath) || /\.test\.tsx?$/u.test(relativePath)) {
      continue;
    }
    const lazyPath = path.resolve("ui/src", relativePath);
    const lazySource = fs.readFileSync(lazyPath, "utf8");
    if (!/\blazy\b|\.preload\b/u.test(lazySource)) {
      continue;
    }
    lazySources.set(lazyPath, lazySource);
  }
  for (const [target, names] of solidLazyConsumerEdges(lazySources)) {
    for (const name of names) {
      const relative = path
        .relative(path.dirname(path.resolve(filePath)), target)
        .replaceAll("\\", "/");
      imports.push(
        `import { ${name} as __solidLazy${imports.length} } from ${JSON.stringify(relative)};`,
      );
    }
  }
  return `${source}\n${imports.join("\n")}`;
}
