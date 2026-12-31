import { generateWAMessageFromContent, type WASocket } from "baileys";
import type { WhatsAppApprovalCard } from "../approval-buttons.js";

export async function relayWhatsAppApprovalCard(params: {
  jid: string;
  userJid: string;
  messageId?: string;
  card: WhatsAppApprovalCard;
  relayMessage: WASocket["relayMessage"];
}) {
  const { card, jid } = params;
  const message = generateWAMessageFromContent(
    jid,
    {
      interactiveMessage: {
        header: { title: card.title, hasMediaAttachment: false },
        body: { text: card.body },
        footer: { text: card.footer },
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
