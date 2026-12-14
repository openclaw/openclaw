import type { Static } from "typebox";
import {
  DiagnosticsCpuProfileParamsSchema,
  type DiagnosticsHeapProfileParamsSchema,
} from "./diagnostics-schemas.js";

export { DiagnosticsCpuProfileParamsSchema };
export type DiagnosticsCpuProfileParams = Static<typeof DiagnosticsCpuProfileParamsSchema>;
export type DiagnosticsHeapProfileParams = Static<typeof DiagnosticsHeapProfileParamsSchema>;
