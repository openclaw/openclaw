import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { list } from "tar/raw";
import { isRecord } from "./lib/record-shared.mjs";

function exportedNames(source: string, subpath: string) {
  const names = new Set<string>();
  for (const statement of parse(source, { ecmaVersion: "latest", sourceType: "module" }).body) {
    if (statement.type === "ExportDefaultDeclaration") {
      names.add("default");
    } else if (statement.type === "ExportAllDeclaration") {
      const name = statement.exported;
      if (!name) {
        throw new Error(`Cannot enumerate wildcard re-exports in ${subpath}`);
      }
      names.add(name.type === "Identifier" ? name.name : String(name.value));
    } else if (statement.type === "ExportNamedDeclaration") {
      for (const { exported } of statement.specifiers) {
        names.add(exported.type === "Identifier" ? exported.name : String(exported.value));
      }
      const declaration = statement.declaration;
      if (declaration?.type === "VariableDeclaration") {
        for (const { id } of declaration.declarations) {
          if (id.type !== "Identifier") {
            throw new Error(`Cannot enumerate destructured exports in ${subpath}`);
          }
          names.add(id.name);
        }
      } else if (declaration) {
        names.add(declaration.id.name);
      }
    }
  }
  return names;
}

async function readPackage(file: string) {
  const files = new Map<string, string>();
  await list({
    file,
    async onEntry(entry) {
      const key = entry.path;
      if (
        key !== "package/package.json" &&
        !/^package\/dist\/plugin-sdk\/[^/]+\.m?js$/u.test(key)
      ) {
        return;
      }
      if (files.has(key) || entry.type !== "File") {
        throw new Error(`Expected one file for ${key}`);
      }
      files.set(key, await entry.text());
    },
  });
  const manifest: unknown = JSON.parse(files.get("package/package.json") ?? "null");
  if (!isRecord(manifest) || manifest.name !== "openclaw" || !isRecord(manifest.exports)) {
    throw new Error("Expected a packed OpenClaw manifest with exports");
  }
  return { exports: manifest.exports, files };
}

function namesFor(pkg: Awaited<ReturnType<typeof readPackage>>, path: string) {
  const target = pkg.exports[path];
  const js = isRecord(target) ? target.default : target;
  const body =
    typeof js === "string" && js.startsWith("./")
      ? pkg.files.get(`package/${js.slice(2)}`)
      : undefined;
  if (body === undefined) {
    throw new Error(`Missing packed JavaScript target for ${path}`);
  }
  return exportedNames(body, path);
}

export async function comparePluginSdkRuntimeExports(baseline: string, candidate: string) {
  const before = await readPackage(baseline);
  const after = await readPackage(candidate);
  const paths = Object.keys(before.exports)
    .filter((key) => {
      const entry = before.exports[key];
      return (
        key.startsWith("./plugin-sdk/") &&
        isRecord(entry) &&
        Object.hasOwn(entry, "default") &&
        !Object.hasOwn(entry, "types")
      );
    })
    .toSorted();
  const removed: { subpath: string; missingSubpath: boolean; names: string[] }[] = [];
  let checkedNames = 0;
  for (const subpath of paths) {
    const names = namesFor(before, subpath);
    checkedNames += names.size;
    const missingSubpath = !Object.hasOwn(after.exports, subpath);
    const current = missingSubpath ? new Set<string>() : namesFor(after, subpath);
    const missing = [...names].filter((name) => !current.has(name)).toSorted();
    if (missingSubpath || missing.length) {
      removed.push({ subpath, missingSubpath, names: missing });
    }
  }
  return { checkedSubpaths: paths.length, checkedNames, removed };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [baseline, candidate, extra] = process.argv.slice(2);
    if (!baseline || !candidate || extra !== undefined) {
      throw new Error(
        "Usage: node scripts/report-plugin-sdk-runtime-exports.mts <baseline.tgz> <candidate.tgz>",
      );
    }
    console.log(JSON.stringify(await comparePluginSdkRuntimeExports(baseline, candidate), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("[report-plugin-sdk-runtime-exports] FAILED (exit 1)");
    process.exitCode = 1;
  }
}
