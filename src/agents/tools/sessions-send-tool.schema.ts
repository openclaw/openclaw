import { Type } from "typebox";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { requesterProfileSchema } from "../schema/typebox.js";

export const SESSIONS_SEND_DESCRIPTION_MAX_LENGTH = 280;

const MODE_DESCRIPTION =
  'Omit for routine messages, including when asked to "follow up": a busy peer then reads them in its active run. mode followup means the opposite: the message waits for a separate turn after that run ends.';

export const SessionsSendToolSchema = Type.Object({
  user: requesterProfileSchema({ defaultToTurnOwner: true }),
  sessionKey: Type.Optional(Type.String()),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  message: Type.String(),
  description: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: SESSIONS_SEND_DESCRIPTION_MAX_LENGTH,
      pattern: "\\S",
      description:
        "Optional sender-written preview: one short paragraph of at most 280 characters. Without it, the preview shows the start of the message. The full message remains expandable.",
    }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        "Omit unless you cannot continue without the reply. Above 0, a busy peer handles the message only after its active run.",
    }),
  ),
  mode: Type.Optional(
    Type.Union(
      [
        Type.Literal("notify"),
        Type.Literal("steer"),
        Type.Literal("followup"),
        Type.Literal("resume"),
      ],
      { description: MODE_DESCRIPTION },
    ),
  ),
});

export const WorkerSendSchema = Type.Object({
  ...Type.Omit(SessionsSendToolSchema, ["user", "mode", "timeoutSeconds", "label", "agentId"])
    .properties,
  mode: Type.Optional(
    Type.Union([Type.Literal("steer"), Type.Literal("followup")], {
      description: MODE_DESCRIPTION,
    }),
  ),
});

const SessionsSendDeliverySchema = Type.Object(
  {
    status: Type.Union([Type.Literal("pending"), Type.Literal("skipped")]),
  },
  { additionalProperties: false },
);

export const SessionsSendOutputSchema = Type.Union([
  Type.Object(
    {
      status: Type.Literal("started"),
      async: Type.Literal(true),
      runId: Type.String(),
      sessionKey: Type.String(),
      mode: Type.Union([Type.Literal("resume"), Type.Literal("followup")]),
      retained: Type.Object(
        {
          acceptance: Type.Literal("not_accepted"),
          reason: Type.Literal("plugin_reload_self_hold"),
          plugins: Type.Array(Type.String()),
          durability: Type.Literal("process"),
          continuation: Type.Literal("after_turn"),
        },
        { additionalProperties: false },
      ),
      message: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("accepted"),
      mode: Type.Literal("resume"),
      runId: Type.String(),
      taskRunId: Type.String(),
      sessionKey: Type.String(),
      completion: Type.Literal("task"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("queued"),
      sessionKey: Type.String(),
      notificationId: Type.String(),
      durability: Type.Literal("process"),
      runStarted: Type.Literal(false),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Union([Type.Literal("error"), Type.Literal("forbidden")]),
      error: Type.String(),
      selfHold: Type.Optional(
        Type.Object(
          {
            retained: Type.Literal(false),
            acceptance: Type.Union([Type.Literal("not_accepted"), Type.Literal("uncertain")]),
            plugins: Type.Array(Type.String()),
            why: Type.String(),
          },
          { additionalProperties: false },
        ),
      ),
      sessionKey: Type.Optional(Type.String()),
      sentBeforeError: Type.Optional(Type.Literal(true)),
      notSent: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("accepted"),
      sessionKey: Type.String(),
      targetDisposition: Type.Union([Type.Literal("queued"), Type.Literal("steered")]),
      delivery: SessionsSendDeliverySchema,
      note: Type.Optional(Type.String()),
      replyWait: Type.Optional(
        Type.Object(
          { status: Type.Literal("unavailable"), reason: Type.String() },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("timeout"),
      error: Type.String(),
      sentBeforeError: Type.Literal(true),
      sessionKey: Type.String(),
      delivery: Type.Optional(SessionsSendDeliverySchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("no_reply"),
      sessionKey: Type.String(),
      message: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runId: Type.String(),
      status: Type.Literal("ok"),
      sessionKey: Type.String(),
      delivery: SessionsSendDeliverySchema,
      reply: Type.String(),
      replyTruncated: Type.Optional(Type.Literal(true)),
      note: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
]);
