import path from "node:path";
import { expect, it } from "vitest";
import { createNativeTypeScriptProject } from "../../scripts/lib/native-typescript.mts";

it("lets embedding adapters declare runtime formats and text reuse independently", () => {
  const cwd = path.resolve(import.meta.dirname, "../..");
  const configFileName = "tsconfig.embedding-provider-types.json";
  const sourceFileName = path.join(cwd, "embedding-provider.consumer.ts");
  const session = createNativeTypeScriptProject({
    cwd,
    configFileName,
    files: {
      [configFileName]: JSON.stringify({
        extends: "./tsconfig.json",
        compilerOptions: { strict: true, exactOptionalPropertyTypes: true },
        files: [sourceFileName],
        include: [],
      }),
      [sourceFileName]: `import type { EmbeddingProvider, EmbeddingProviderAdapter } from "openclaw/plugin-sdk/embedding-providers";
declare const provider: EmbeddingProvider;
export const formatsOnly: EmbeddingProviderAdapter = {
  id: provider.id,
  create: async () => ({
    provider,
    runtime: { id: provider.id, inlineMedia: { mimeTypes: ["image/jpeg"] } },
  }),
};
export const reuseOnly: EmbeddingProviderAdapter = {
  id: provider.id,
  mediaMimeTypes: () => ["image/png"],
  create: async () => ({
    provider,
    runtime: { id: provider.id, inlineMedia: { preservesTextEmbeddings: true } },
  }),
};
`,
    },
  });
  try {
    expect(session.project.program.getSemanticDiagnostics(sourceFileName)).toEqual([]);
  } finally {
    session.close();
  }
});
