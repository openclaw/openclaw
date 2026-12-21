import { isBuiltin } from "node:module";
import path from "node:path";
import { parse, tokTypes, type ArrayExpression } from "acorn";
import { createJiti } from "./jiti-factory.js";
import type { PluginGenerationArtifact } from "./plugin-generation-artifact.types.js";
import { readPluginCapturedCode } from "./plugin-source-file.js";
import { visitPluginSourceReferences } from "./plugin-source-references.js";

export function isPackageLocalConfigRepair(artifact: PluginGenerationArtifact, source: string) {
  const pending = new Set([source]);
  for (const file of pending) {
    const code = readPluginCapturedCode(artifact.resolve(file));
    if (!importsBelongToStateCallbacks(code, file === source)) {
      return false;
    }
    let local = true;
    const imports = visitPluginSourceReferences(
      file,
      code,
      () => createJiti(file, { fsCache: false, moduleCache: false, tryNative: false }),
      (specifier, kind) => {
        if (kind !== "import" || (!isHostImport(specifier) && !localChunk(specifier))) {
          local = false;
        }
      },
    );
    if (!local) {
      return false;
    }
    for (const specifier of imports) {
      if (!isHostImport(specifier)) {
        pending.add(path.resolve(path.dirname(file), specifier));
      }
    }
    function localChunk(specifier: string) {
      return (
        /^\.\/(?:\.setup\/)?[\w.-]+\.m?js$/u.test(specifier) &&
        artifact.hasSource(path.resolve(path.dirname(file), specifier))
      );
    }
  }
  return true;
}

function isHostImport(specifier: string) {
  return isBuiltin(specifier) || specifier.startsWith("openclaw/plugin-sdk/");
}

function importsBelongToStateCallbacks(code: string, entry: boolean) {
  const uses = new Set<number>();
  let program;
  try {
    program = parse(code, {
      ecmaVersion: "latest",
      sourceType: "module",
      onToken(token) {
        if (
          token.type.keyword === "import" ||
          (token.type === tokTypes.name &&
            (!("value" in token) || token.value === "stateMigrations"))
        ) {
          uses.add(token.start);
        }
      },
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      uses.delete(statement.start);
    }
    if (!entry) {
      continue;
    }
    if (statement.type === "ExportNamedDeclaration") {
      for (const item of statement.specifiers) {
        if (item.exported.type === "Identifier" && item.exported.name === "stateMigrations") {
          uses.delete(item.local.start);
          uses.delete(item.exported.start);
        }
      }
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {
      continue;
    }
    for (const { id, init } of declaration.declarations) {
      if (
        id.type !== "Identifier" ||
        id.name !== "stateMigrations" ||
        init?.type !== "ArrayExpression"
      ) {
        continue;
      }
      uses.delete(id.start);
      excludeMigrationCallbacks(init, uses);
    }
  }
  return uses.size === 0;
}

function excludeMigrationCallbacks(migrations: ArrayExpression, uses: Set<number>) {
  for (const action of migrations.elements) {
    if (action?.type !== "ObjectExpression") {
      continue;
    }
    for (const field of action.properties) {
      if (
        field.type !== "Property" ||
        field.computed ||
        field.key.type !== "Identifier" ||
        !["detectLegacyState", "migrateLegacyState", "collectBackupResources"].includes(
          field.key.name,
        ) ||
        (field.value.type !== "ArrowFunctionExpression" &&
          field.value.type !== "FunctionExpression") ||
        !field.value.async
      ) {
        continue;
      }
      const body = field.value.body;
      for (const start of uses) {
        if (start >= body.start && start < body.end) {
          uses.delete(start);
        }
      }
    }
  }
}
