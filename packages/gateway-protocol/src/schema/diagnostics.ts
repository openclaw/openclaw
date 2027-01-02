import * as Checks from "../compiled/protocol.generated/schema-diagnostics.js";
import { createProtocolValidator } from "../protocol-validator.js";
import {
  DiagnosticsCpuProfileParamsSchema,
  DiagnosticsHeapProfileParamsSchema,
  DiagnosticsHeapSnapshotParamsSchema,
} from "./diagnostics-schemas.js";

export * from "./diagnostics-cpu-profile.js";

export const validateDiagnosticsCpuProfileParams = createProtocolValidator(
  DiagnosticsCpuProfileParamsSchema,
  Checks.isDiagnosticsCpuProfileParams,
);

export const validateDiagnosticsHeapProfileParams = createProtocolValidator(
  DiagnosticsHeapProfileParamsSchema,
  Checks.isDiagnosticsHeapProfileParams,
);

export const validateDiagnosticsHeapSnapshotParams = createProtocolValidator(
  DiagnosticsHeapSnapshotParamsSchema,
  Checks.isDiagnosticsHeapSnapshotParams,
);
