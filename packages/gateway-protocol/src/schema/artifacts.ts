import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

const ArtifactQueryParamsProperties = {
  sessionKey: Type.Optional(NonEmptyString),
  runId: Type.Optional(NonEmptyString),
  agentId: Type.Optional(NonEmptyString),
  messageRole: Type.Optional(Type.Literal("assistant")),
};

const ArtifactGetParamsSchema = closedObject({
  ...ArtifactQueryParamsProperties,
  artifactId: NonEmptyString,
});

export const ArtifactSummarySchema = closedObject({
  id: NonEmptyString,
  type: NonEmptyString,
  title: NonEmptyString,
  mimeType: Type.Optional(NonEmptyString),
  sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  sessionKey: Type.Optional(NonEmptyString),
  runId: Type.Optional(NonEmptyString),
  messageSeq: Type.Optional(Type.Integer({ minimum: 1 })),
  source: Type.Optional(NonEmptyString),
  image: Type.Optional(closedObject({ url: NonEmptyString })),
  download: closedObject({
    mode: stringLiteralUnion(["bytes", "url", "unsupported"]),
  }),
});

export const ArtifactsListParamsSchema = closedObject({
  ...ArtifactQueryParamsProperties,
  type: Type.Optional(Type.Literal("image")),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});

export const ArtifactsListResultSchema = closedObject({
  artifacts: Type.Array(ArtifactSummarySchema),
  attachments: Type.Optional(
    closedObject({
      sessionId: NonEmptyString,
      messages: Type.Array(Type.Unknown()),
      truncated: Type.Optional(Type.Boolean()),
    }),
  ),
  nextCursor: Type.Optional(NonEmptyString),
  omittedOversized: Type.Optional(Type.Boolean()),
});

export const ArtifactsGetParamsSchema = ArtifactGetParamsSchema;

export const ArtifactsGetResultSchema = closedObject({
  artifact: ArtifactSummarySchema,
});

export const ArtifactsDownloadParamsSchema = closedObject({
  ...ArtifactQueryParamsProperties,
  artifactId: NonEmptyString,
  transport: Type.Optional(Type.Literal("http")),
  previewWidth: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const ArtifactsDownloadResultSchema = closedObject({
  artifact: ArtifactSummarySchema,
  encoding: Type.Optional(Type.Literal("base64")),
  data: Type.Optional(Type.String()),
  url: Type.Optional(NonEmptyString),
  expiresAt: Type.Optional(NonEmptyString),
});

export type ArtifactSummary = Static<typeof ArtifactSummarySchema>;
export type ArtifactsListParams = Static<typeof ArtifactsListParamsSchema>;
export type ArtifactsListResult = Static<typeof ArtifactsListResultSchema>;
export type ArtifactsGetParams = Static<typeof ArtifactsGetParamsSchema>;
export type ArtifactsGetResult = Static<typeof ArtifactsGetResultSchema>;
export type ArtifactsDownloadParams = Static<typeof ArtifactsDownloadParamsSchema>;
export type ArtifactsDownloadResult = Static<typeof ArtifactsDownloadResultSchema>;
