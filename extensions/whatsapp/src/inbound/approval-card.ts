import { generateWAMessageFromContent, type WASocket } from "baileys";
import { formatExecApprovalExpiresIn } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { WhatsAppApprovalCard } from "../approval-buttons.js";

export async function relayWhatsAppApprovalCard(params: {
  jid: string;
  userJid: string;
  messageId?: string;
  card: WhatsAppApprovalCard;
  nowMs: number;
  relayMessage: WASocket["relayMessage"];
}) {
  const { card, jid } = params;
  const expires = formatExecApprovalExpiresIn(card.expiresAtMs, params.nowMs);
  const duration = expires === "1m" ? "1 minute" : expires.replace(/^(\d+)m$/, "$1 minutes");
  const message = generateWAMessageFromContent(
    jid,
    {
      interactiveMessage: {
        header: { title: card.title, hasMediaAttachment: false },
        body: { text: card.body },
        footer: { text: `Expires in ${duration}` },
        nativeFlowMessage: {
          messageVersion: 1,
          buttons: card.buttons.map(({ id, text }) => ({
            name: "quick_reply",
            buttonParamsJson: JSON.stringify({ display_text: text, id }),
          })),
        },
      },
    },
    { userJid: params.userJid, messageId: params.messageId },
  );
  await params.relayMessage(jid, message.message!, {
    messageId: message.key.id!,
    additionalNodes: [
      {
        tag: "biz",
        attrs: {},
        content: [
          {
            tag: "interactive",
            attrs: { type: "native_flow", v: "1" },
            content: [{ tag: "native_flow", attrs: { v: "9", name: "mixed" } }],
          },
        ],
      },
    ],
  });
  return message;
}
