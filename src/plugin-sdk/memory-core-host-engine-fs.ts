export { root } from "../infra/fs-safe.js";
export { resolveUserPath } from "../utils.js";
export { resolveLocalPathToCwd } from "../agents/sessions/tools/path-utils.js";
export {
  buildFileEntry,
  buildMultimodalChunkForIndexing,
  listMemoryFiles,
  matchesExtraMemoryPathEntry,
  normalizeExtraMemoryPathEntries,
  shouldSkipMemorySearchPath,
} from "../../packages/memory-host-sdk/src/host/internal.js";
export { classifyMemoryMultimodalPath } from "../../packages/memory-host-sdk/src/host/multimodal.js";
export { readMemoryFile } from "../../packages/memory-host-sdk/src/host/read-file.js";
export { captureMemoryReadSource } from "../memory/memory-artifact-provenance-deprecated.js";
