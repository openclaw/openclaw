import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";
import type { desktopActions } from "./wizard.js";

export type DesktopAction = (typeof desktopActions)[number];
export type DesktopPermissionId = "screenRecording" | "accessibility" | "eventPosting";
export type DesktopTestResult = {
  outcome: "passed" | "failed" | "cancelled";
  step?: string;
  atMs: number;
};
export type GatewayDesktopStatus = {
  hostName: string;
  platform: string;
  target: "interactive" | "managed" | "manual" | "none";
  selection: "unset" | "on" | "off";
  pendingApplication?: boolean;
  approval: "valid" | "missing" | "unknown";
  availability: "available" | "unavailable" | "unknown";
  permissions: {
    id: DesktopPermissionId;
    state: "granted" | "missing" | "unknown" | "notApplicable";
  }[];
  lastTest: DesktopTestResult | null;
  actions: DesktopAction[];
};

export const ComputerStatusParamsSchema = Type.Object(
  {
    probe: Type.Optional(Type.Boolean()),
    includeDesktop: Type.Optional(Type.Boolean()),
  },
  {
    additionalProperties: false,
    allOf: [
      Type.Union([
        Type.Object({ includeDesktop: Type.Optional(Type.Literal(false)) }),
        Type.Object({ probe: Type.Literal(false) }),
      ]),
    ],
  },
);

export const ComputerInvokeParamsSchema = closedObject({
  command: Type.Enum(["screen.snapshot", "computer.act"]),
  params: Type.Record(Type.String(), Type.Unknown()),
  generation: NonEmptyString,
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  idempotencyKey: NonEmptyString,
});

export type ComputerStatusParams = Static<typeof ComputerStatusParamsSchema>;
export type ComputerInvokeParams = Static<typeof ComputerInvokeParamsSchema>;
