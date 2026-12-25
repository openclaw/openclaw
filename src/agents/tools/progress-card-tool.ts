import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  PROGRESS_CARD_MAX_STEPS,
  ProgressCardStepSchema,
  type ProgressCardPutResult,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  normalizeProgressCardInput,
  ProgressCardInputError,
} from "../../session-cards/progress-card-input.js";
import { recordProgressCardWrite } from "../tool-source-reply-completion.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, textResult, ToolInputError } from "./common.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";

const ProgressCardToolSchema = Type.Object(
  {
    markdown: Type.Optional(Type.String()),
    plan: Type.Optional(Type.Array(ProgressCardStepSchema, { maxItems: PROGRESS_CARD_MAX_STEPS })),
  },
  { additionalProperties: false },
);

const INVISIBLE_PROGRESS_CARD_NOTE =
  "Progress cards are not visible in this chat surface; send a visible reply if the user needs an update.";

type ProgressCardToolOptions = {
  agentSessionKey?: string;
  agentId?: string;
  visibleInChat?: boolean;
  onPlanSaved?: (unfinished: boolean) => void;
};

export function createProgressCardTool(options: ProgressCardToolOptions = {}): AnyAgentTool {
  return {
    name: "progress_card",
    label: "Progress Card",
    description: [
      "Replace this session's durable progress card. Create one for substantial work with at least two real sequential steps.",
      "Keep all remaining actionable steps in `plan` on each update, and mark every step that is running now as `in_progress`. Use `markdown` for the latest result, blocker, or next step.",
      'Lead with a bar only for observed completed and total counts. Prefer work units over plan phases. Label the outcome, e.g. `<progress aria-label="PRs reviewed · 12/30" value="12" max="30"></progress>`. Use short status if counts are unknown. Other HTML is stripped. Link known URLs.',
      "Keep working through verification. If a pause or blocker stops all work, omit `plan` and record the unfinished work, blocker, owner, and resume condition in Markdown.",
      "Update on meaningful changes. Clear with both fields empty. Limits are 8 KB of Markdown and 50 steps.",
    ].join(" "),
    parameters: ProgressCardToolSchema,
    execute: async (_toolCallId, rawArgs) => {
      const sessionKey = options.agentSessionKey?.trim();
      if (!sessionKey) {
        throw new ToolInputError("progress_card requires an agent session");
      }
      let input;
      try {
        const params = asOptionalObjectRecord(rawArgs);
        input = normalizeProgressCardInput({
          markdown: params?.markdown,
          plan: params?.plan,
        });
      } catch (error) {
        if (error instanceof ProgressCardInputError) {
          throw new ToolInputError(error.message);
        }
        throw error;
      }
      const result = await callInProcessGatewayTool<ProgressCardPutResult>("progressCard.put", {
        sessionKey,
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
        ...(input.markdown ? { markdown: input.markdown } : {}),
        ...(input.steps ? { plan: input.steps } : {}),
      });
      const completed =
        result.card?.steps?.filter((step) => step.status === "completed").length ?? 0;
      const total = result.card?.steps?.length ?? 0;
      recordProgressCardWrite(result.card !== null);
      options.onPlanSaved?.(completed < total);
      const visibleInChat = options.visibleInChat !== false;
      const payload = {
        revision: result.card?.revision ?? null,
        steps: total > 0 ? { completed, total } : null,
        ...(result.card && !visibleInChat ? { visibleInChat: false as const } : {}),
      };
      if (result.card && !total) {
        return textResult(
          JSON.stringify({
            ...payload,
            next: `${
              !visibleInChat ? `${INVISIBLE_PROGRESS_CARD_NOTE} ` : ""
            }No checklist saved. If authorized steps can still advance, include them in plan with the status and continue. Leave paused or blocked work in markdown only.`,
          }),
          payload,
        );
      }
      const json = jsonResult(payload);
      return {
        ...json,
        content: [
          {
            type: "text",
            text: !result.card
              ? "Progress card cleared"
              : !visibleInChat
                ? `Progress card saved internally (rev ${result.card.revision}, ${completed}/${total} done). ${INVISIBLE_PROGRESS_CARD_NOTE}`
                : `Progress card updated (rev ${result.card.revision}, ${completed}/${total} done)`,
          },
          ...json.content,
        ],
      };
    },
  };
}
