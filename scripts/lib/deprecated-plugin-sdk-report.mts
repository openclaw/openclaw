import {
  buildDeprecatedPluginSdkSubpaths,
  normalizePluginSdkSpecifier,
} from "../../src/plugins/compat/registry.ts";
import { buildDeprecatedPluginSdkModuleSpecifiers } from "./deprecated-plugin-sdk-usage.mts";
import { createNativeTypeScriptParser } from "./native-typescript.mts";
import { toLine, visitModuleSpecifiers } from "./ts-guard-utils.mts";
import { isTypeOnlyModuleReference } from "./type-only-module-reference.mts";

export function createSdkImportReport() {
  const registry = buildDeprecatedPluginSdkSubpaths();
  const restricted = new Set(
    buildDeprecatedPluginSdkModuleSpecifiers().map(normalizePluginSdkSpecifier),
  );
  const paths = [...new Set([...registry.keys(), ...restricted])].toSorted();
  const rows = new Map(paths.map((path) => [path, { value: 0, type: 0 }]));
  const references: string[] = [];
  const parser = createNativeTypeScriptParser();
  const batch: { fileName: string; text: string }[] = [];

  function flush() {
    for (const [index, file] of parser.parseSourceFiles(batch).entries()) {
      visitModuleSpecifiers(
        file,
        ({ node, specifier }) => {
          const path = normalizePluginSdkSpecifier(specifier);
          const row = rows.get(path);
          if (!row) {
            return;
          }
          const kind = isTypeOnlyModuleReference(node) ? "type" : "value";
          row[kind]++;
          references.push(`${batch[index]!.fileName}:${toLine(file, node)} ${kind} ${path}`);
        },
        { includeCommonJs: true, includeImportTypes: true },
      );
    }
    batch.length = 0;
  }

  return {
    add(fileName: string, text: string) {
      const mayContainEscapedSpecifier = text.includes("\\");
      if (!mayContainEscapedSpecifier && !paths.some((path) => text.includes(path))) {
        return;
      }
      batch.push({ fileName, text });
      if (batch.length === 32) {
        flush();
      }
    },
    print() {
      if (batch.length) {
        flush();
      }
      console.log(`SDK imports (registry=${registry.size}, restricted=${restricted.size})`);
      for (const [path, counts] of rows) {
        const rule = restricted.has(path) ? "restricted" : "advisory";
        console.log(
          `${path} ${registry.get(path)?.status ?? "unlisted"} ${rule} value=${counts.value} type=${counts.type}`,
        );
      }
      for (const location of references.toSorted()) {
        console.log(location);
      }
    },
    close: parser.close,
  };
}
