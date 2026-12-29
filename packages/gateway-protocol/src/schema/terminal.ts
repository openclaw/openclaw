import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import {
  SessionCatalogLocatorSchema,
  SessionsCatalogStartTerminalResultSchema,
} from "./sessions-catalog.js";
import { withSince } from "./since.js";
import {
  MAX_TERMINAL_UPLOAD_BASE64_LENGTH,
  MAX_TERMINAL_UPLOAD_BYTES,
  MAX_TERMINAL_UPLOAD_NAME_LENGTH,
} from "./terminal-constants.js";

const TerminalDimension = Type.Integer({ minimum: 1, maximum: 2000 });

export const TerminalOpenParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  sessionKey: Type.Optional(NonEmptyString),
  catalog: Type.Optional(SessionCatalogLocatorSchema),
  restart: Type.Optional(
    closedObject({
      previousSessionId: NonEmptyString,
      cwd: NonEmptyString,
      ownerSessionId: Type.Optional(NonEmptyString),
    }),
  ),
  cols: TerminalDimension,
  rows: TerminalDimension,
});
export type TerminalOpenParams = Static<typeof TerminalOpenParamsSchema>;

export const TerminalOpenResultSchema = closedObject(
  SessionsCatalogStartTerminalResultSchema.properties,
);
export type TerminalOpenResult = Static<typeof TerminalOpenResultSchema>;

export const TerminalInputParamsSchema = closedObject({
  sessionId: NonEmptyString,
  data: Type.String(),
});
export type TerminalInputParams = Static<typeof TerminalInputParamsSchema>;

export const TerminalUploadParamsSchema = closedObject({
  sessionId: NonEmptyString,
  name: Type.String({ minLength: 1, maxLength: MAX_TERMINAL_UPLOAD_NAME_LENGTH }),
  contentBase64: Type.String({ maxLength: MAX_TERMINAL_UPLOAD_BASE64_LENGTH }),
});
export type TerminalUploadParams = Static<typeof TerminalUploadParamsSchema>;

export const TerminalUploadResultSchema = closedObject({
  path: NonEmptyString,
  size: Type.Integer({ minimum: 0, maximum: MAX_TERMINAL_UPLOAD_BYTES }),
  uploadPathStyle: Type.Optional(Type.Literal("native")),
});
export type TerminalUploadResult = Static<typeof TerminalUploadResultSchema>;
export type TerminalUploadPathStyle = NonNullable<TerminalUploadResult["uploadPathStyle"]>;

export const TerminalResizeParamsSchema = closedObject({
  sessionId: NonEmptyString,
  cols: TerminalDimension,
  rows: TerminalDimension,
});
export type TerminalResizeParams = Static<typeof TerminalResizeParamsSchema>;

export const TerminalCloseParamsSchema = closedObject({ sessionId: NonEmptyString });
export type TerminalCloseParams = Static<typeof TerminalCloseParamsSchema>;

export const TerminalAttachParamsSchema = closedObject({ sessionId: NonEmptyString });
export type TerminalAttachParams = Static<typeof TerminalAttachParamsSchema>;

export const TerminalAttachResultSchema = closedObject({
  ...TerminalOpenResultSchema.properties,
  owner: Type.Optional(Type.Union([Type.Literal("conn"), Type.String({ pattern: "^agent:.+" })])),
  buffer: Type.String(),
  seq: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type TerminalAttachResult = Static<typeof TerminalAttachResultSchema>;

export const TerminalSessionInfoSchema = closedObject({
  sessionId: NonEmptyString,
  agentId: NonEmptyString,
  shell: NonEmptyString,
  title: Type.Optional(NonEmptyString),
  cwd: NonEmptyString,
  confined: Type.Boolean(),
  attached: Type.Boolean(),
  owner: Type.Optional(Type.Union([Type.Literal("conn"), Type.String({ pattern: "^agent:.+" })])),
  createdAtMs: Type.Integer({ minimum: 0 }),
});
export type TerminalSessionInfo = Static<typeof TerminalSessionInfoSchema>;

export const TerminalListResultSchema = closedObject({
  sessions: Type.Array(TerminalSessionInfoSchema),
});
export type TerminalListResult = Static<typeof TerminalListResultSchema>;

export const TerminalAckResultSchema = closedObject({ ok: Type.Boolean() });
export type TerminalAckResult = Static<typeof TerminalAckResultSchema>;

export const TerminalDataEventSchema = withSince(
  "2026.7",
  closedObject({
    sessionId: NonEmptyString,
    seq: Type.Integer({ minimum: 0 }),
    data: Type.String(),
  }),
);
export type TerminalDataEvent = Static<typeof TerminalDataEventSchema>;

export const TerminalExitEventSchema = withSince(
  "2026.7",
  closedObject({
    sessionId: NonEmptyString,
    exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    signal: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    reason: Type.Optional(
      Type.Union([
        Type.Literal("process_exit"),
        Type.Literal("closed"),
        Type.Literal("disconnected"),
        Type.Literal("detached"),
        Type.Literal("error"),
      ]),
    ),
    error: Type.Optional(Type.String()),
    restart: Type.Optional(
      closedObject({
        agentId: NonEmptyString,
        cwd: NonEmptyString,
        owner: Type.Optional(
          closedObject({ sessionKey: NonEmptyString, sessionId: NonEmptyString }),
        ),
      }),
    ),
  }),
);
export type TerminalExitEvent = Static<typeof TerminalExitEventSchema>;

export const TerminalEventSchema = withSince(
  "2026.7",
  Type.Union([TerminalDataEventSchema, TerminalExitEventSchema]),
);
export type TerminalEvent = Static<typeof TerminalEventSchema>;
