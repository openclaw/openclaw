// Gateway Protocol schema module defines source-agnostic desktop validation shapes.
import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { WorkerDesktopAppIdSchema } from "./environments.js";
import { NonEmptyString } from "./primitives.js";

// Desktop sources are additive; node and future source kinds append new union arms.
const SandboxDesktopSourceSchema = closedObject({
  kind: Type.Literal("sandbox"),
  sessionKey: NonEmptyString,
  agentId: Type.Optional(NonEmptyString),
});

export const DesktopSourceSchema = Type.Union([
  closedObject({ kind: Type.Literal("host") }),
  closedObject({ kind: Type.Literal("environment"), environmentId: NonEmptyString }),
  closedObject({ kind: Type.Literal("node"), nodeId: NonEmptyString }),
  SandboxDesktopSourceSchema,
]);

const DesktopObserveCredentialsSchema = closedObject({
  username: Type.Optional(NonEmptyString),
  password: Type.Optional(NonEmptyString),
});

export const DesktopObserveParamsSchema = Type.Union([
  closedObject({
    source: closedObject({ kind: Type.Literal("host") }),
    control: Type.Optional(Type.Boolean()),
    // Credentials exist only for this observe attempt and are never persisted or returned.
    credentials: Type.Optional(DesktopObserveCredentialsSchema),
  }),
  closedObject({
    source: closedObject({ kind: Type.Literal("environment"), environmentId: NonEmptyString }),
    control: Type.Optional(Type.Boolean()),
  }),
  closedObject({
    source: closedObject({ kind: Type.Literal("node"), nodeId: NonEmptyString }),
    control: Type.Optional(Type.Boolean()),
    credentials: Type.Optional(DesktopObserveCredentialsSchema),
  }),
  closedObject({
    source: SandboxDesktopSourceSchema,
    control: Type.Optional(Type.Boolean()),
  }),
]);

export const DesktopObserveResultSchema = closedObject({
  transport: Type.String({ enum: ["rfb"] }),
  wsPath: NonEmptyString,
  expiresAtMs: Type.Integer({ minimum: 0 }),
  control: Type.Boolean(),
  // Separate, screen-owned stream; capture waits for an explicit viewer action.
  audio: Type.Optional(
    closedObject({
      wsPath: NonEmptyString,
      encoding: Type.Literal("pcm-s16le"),
      sampleRate: Type.Literal(48000),
      channels: Type.Literal(2),
    }),
  ),
  // A fixed diagnostic category, never native stderr or host paths.
  audioUnavailableReason: Type.Optional(Type.Literal("setup-unavailable")),
  // Permission to request resizing, not proof that the RFB server supports it.
  canResize: Type.Optional(Type.Boolean()),
  vncPassword: Type.Optional(NonEmptyString),
  // Auth drives credential prompting without coupling clients to RFB security numbers.
  auth: Type.Optional(Type.String({ enum: ["none", "vnc-password", "ard-account"] })),
  // Gateway-side pre-auth keeps credentials out of the browser RFB client.
  preauthenticated: Type.Optional(Type.Boolean()),
});

export const DesktopLaunchParamsSchema = closedObject({
  source: closedObject({ kind: Type.Literal("environment"), environmentId: NonEmptyString }),
  app: WorkerDesktopAppIdSchema,
});

export const DesktopReleaseParamsSchema = closedObject({
  wsPath: NonEmptyString,
});

export const DesktopReleaseResultSchema = closedObject({
  released: Type.Boolean(),
});

export type DesktopSource = Static<typeof DesktopSourceSchema>;
export type DesktopObserveParams = Static<typeof DesktopObserveParamsSchema>;
export type DesktopObserveResult = Static<typeof DesktopObserveResultSchema>;
export type DesktopLaunchParams = Static<typeof DesktopLaunchParamsSchema>;
export type DesktopReleaseParams = Static<typeof DesktopReleaseParamsSchema>;
export type DesktopReleaseResult = Static<typeof DesktopReleaseResultSchema>;
