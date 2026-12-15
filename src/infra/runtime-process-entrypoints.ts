import { createRuntimeProcessEntrypoints } from "./runtime-process-manifest.ts";

export const SQLITE_READONLY_CHILD_ARG = "--openclaw-sqlite-readonly-child";

export const runtimeProcessEntrypoints = createRuntimeProcessEntrypoints(import.meta.url);
