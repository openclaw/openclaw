export { getMemorySearchManager } from "./src/memory/index.js";
export { registerMemoryCli } from "./cli.js";
export { createMemoryRuntime } from "./src/runtime-provider.js";
export { createEmbeddingProvider } from "./src/memory/embeddings.js";
export {
  resolveMemoryCacheSummary,
  resolveMemoryFtsState,
  resolveMemoryVectorState,
  type Tone,
} from "openclaw/plugin-sdk/memory-core-host-status";
export { hasConfiguredMemorySecretInput } from "openclaw/plugin-sdk/memory-core-host-secret";
export { configureMemoryCoreState } from "./src/memory-core-state.js";

type SessionCorpus = typeof import("./src/memory/manager-session-corpus.js");

export const listMemorySessionCorpusEntries: SessionCorpus["listMemorySessionCorpusEntries"] =
  async (params) => {
    const { listMemorySessionCorpusEntries } =
      await import("./src/memory/manager-session-corpus.js");
    return listMemorySessionCorpusEntries(params);
  };

export const readMemorySessionSource: SessionCorpus["readMemorySessionSource"] = async (
  params,
  onPage,
) => {
  const { readMemorySessionSource } = await import("./src/memory/manager-session-corpus.js");
  return readMemorySessionSource(params, onPage);
};
