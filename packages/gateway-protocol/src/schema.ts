/**
 * Public schema barrel for the gateway protocol package.
 *
 * Runtime validators import canonical TypeBox schemas from their owning modules;
 * this barrel gives package consumers one stable path for schema-level imports.
 */
export * from "./schema-modules.js";
export {
  validateDiagnosticsCpuProfileParams,
  validateDiagnosticsHeapProfileParams,
  validateDiagnosticsHeapSnapshotParams,
} from "./schema/diagnostics.js";
export { validatePresenceActivityParams, validatePresenceQueryParams } from "./schema/presence.js";
export { validateSystemEventParams } from "./schema/system-event.js";
export * from "./schema/protocol-schemas.js";
