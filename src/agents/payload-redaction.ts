import { projectDiagnosticValue, type DiagnosticProjectionPolicy } from "@openclaw/ai/diagnostics";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";

const REDACTED_MEDIA_DATA = "<redacted>";

const CORE_DIAGNOSTIC_PROJECTION = {
  omitField: (key) => key === "providerReplay",
  propertyScope: "enumerable",
  projectBinary: (binary) => ({
    redacted: REDACTED_MEDIA_DATA,
    bytes: binary.byteLength,
    sha256: sha256Hex(binary),
  }),
  projectMedia: (key, media) => ({
    [key]: REDACTED_MEDIA_DATA,
    ...(media.source === undefined ? {} : { bytes: media.bytes, sha256: sha256Hex(media.source) }),
  }),
} satisfies DiagnosticProjectionPolicy;

export function sanitizeDiagnosticPayload(value: unknown): unknown {
  return projectDiagnosticValue(value, CORE_DIAGNOSTIC_PROJECTION);
}

const TRAJECTORY_EXPORT_PROJECTION = {
  ...CORE_DIAGNOSTIC_PROJECTION,
  unbounded: true,
} satisfies DiagnosticProjectionPolicy;

export function sanitizeTrajectoryExportPayload(value: unknown): unknown {
  return projectDiagnosticValue(value, TRAJECTORY_EXPORT_PROJECTION);
}
