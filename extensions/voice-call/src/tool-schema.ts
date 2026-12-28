import { Type, type TProperties } from "typebox";

const VoiceCallBriefToolSchema = Type.Object(
  {
    task: Type.Optional(Type.String({ maxLength: 2000 })),
    context: Type.Optional(Type.String({ maxLength: 4000 })),
    language: Type.Optional(Type.String({ maxLength: 100 })),
    identity: Type.Optional(
      Type.Union([
        Type.String({ maxLength: 500 }),
        Type.Object(
          {
            introduction: Type.String({ maxLength: 500 }),
            disclose: Type.Optional(
              Type.Union([Type.Literal("volunteer"), Type.Literal("when-asked")]),
            ),
          },
          { additionalProperties: false },
        ),
      ]),
    ),
    disclosures: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 20 })),
    approvals: Type.Optional(Type.String({ maxLength: 2000 })),
    voicemailMessage: Type.Optional(Type.String({ maxLength: 1000 })),
    successCriteria: Type.Optional(Type.String({ maxLength: 1000 })),
    maxDurationSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

const callTarget = Type.String({ description: "Call target", pattern: "\\S" });
const legacyIntro = {
  message: Type.Optional(Type.String({ description: "Optional intro message" })),
  dtmfSequence: Type.Optional(Type.String({ description: "DTMF digits to play before connect" })),
};
const existingCallAction = <T extends TProperties>(fields: T) =>
  Type.Object(fields, { not: { required: ["resumeOnEnd"] } });
const explicitOnly = ["action", "resumeOnEnd"];
const withoutAction = { not: { anyOf: explicitOnly.map((key) => ({ required: [key] })) } };
export const voiceCallOperationFields = ["sid", "callId", "digits"] as const;

export const VoiceCallToolSchema = Type.Union([
  Type.Object({
    action: Type.Literal("initiate_call"),
    brief: Type.Optional(VoiceCallBriefToolSchema),
    resumeOnEnd: Type.Optional(
      Type.Boolean({
        description:
          "Continue this task with the call outcome and available final speech when the call ends. No polling needed.",
      }),
    ),
    to: Type.Optional(callTarget),
    message: Type.String({ description: "Verbatim opening; put the ongoing task in brief.task." }),
    mode: Type.Optional(Type.Union([Type.Literal("notify"), Type.Literal("conversation")])),
    dtmfSequence: Type.Optional(Type.String({ description: "DTMF digits to play before connect" })),
  }),
  existingCallAction({
    action: Type.Literal("steer_call"),
    callId: Type.String({ description: "Exact active call ID" }),
    message: Type.String({ maxLength: 500, description: "Owner instruction for the live call" }),
    mode: Type.Optional(Type.Union([Type.Literal("say"), Type.Literal("guidance")])),
  }),
  existingCallAction({
    action: Type.Literal("continue_call"),
    callId: Type.String({ description: "Call ID" }),
    message: Type.String({ description: "Follow-up message" }),
  }),
  existingCallAction({
    action: Type.Literal("speak_to_user"),
    callId: Type.String({ description: "Call ID" }),
    message: Type.String({ description: "Message to speak" }),
  }),
  existingCallAction({
    action: Type.Literal("send_dtmf"),
    callId: Type.String({ description: "Call ID" }),
    digits: Type.String({ description: "DTMF digits to send" }),
  }),
  existingCallAction({
    action: Type.Literal("end_call"),
    callId: Type.String({ description: "Call ID" }),
  }),
  existingCallAction({
    action: Type.Literal("get_status"),
    callId: Type.String({ description: "Call ID" }),
  }),
  Type.Object(
    { mode: Type.Literal("call"), to: Type.Optional(callTarget), ...legacyIntro },
    withoutAction,
  ),
  Type.Object(
    { to: callTarget, ...legacyIntro },
    {
      not: {
        anyOf: [...explicitOnly, "mode", ...voiceCallOperationFields].map((key) => ({
          required: [key],
        })),
      },
    },
  ),
  Type.Object(
    { mode: Type.Literal("status"), sid: Type.String({ description: "Call SID", pattern: "\\S" }) },
    withoutAction,
  ),
]);
