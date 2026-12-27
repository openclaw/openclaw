import type { Device } from "@e2e-dev/mobile";
import type { Screen } from "e2e";
import type { Message } from "./messages.ts";
import { chat, pairing } from "./selectors.ts";

const REPLY_TIMEOUT_MS = 60_000;

export type MobileChat = { device: Device; platform: string; screen: Screen };

export function chatScreen({ device, platform, screen }: MobileChat) {
  const controls = {
    ios: {
      composer: screen.getByTestId(chat.ios.input),
      send: screen.getByRole("button", chat.ios.send, { exact: true, disabled: false }),
      working: screen.getByTestId(chat.ios.working),
      pairingEntry: screen.getByText(pairing.manual),
    },
    android: {
      composer: screen.getByRole("textbox"),
      send: screen.getByLabel(chat.android.send),
      working: screen.getByLabel(chat.android.stop),
      pairingEntry: screen.getByText(pairing.scan),
    },
  };
  const { composer, send, working, pairingEntry } =
    platform === "ios" ? controls.ios : controls.android;
  const pairingPrompt = screen.getByText(pairing.next, { exact: true }).or(pairingEntry);
  const message = ({ prompt }: Message) => screen.getByText(prompt, { exact: true, visible: true });
  // The ID ties a reply to its prompt without requiring the answer to be correct.
  // The Android header also includes the first reply, followed by a comma and the status.
  const repliesTo = ({ id }: Message) =>
    screen.getByText(new RegExp(`^${id}-[^,]+$`), { visible: true });

  async function draft({ prompt }: Message) {
    await composer.tap();
    await composer.fill(prompt);
    if (await device.isKeyboardShown()) {
      if (platform === "ios") {
        await screen.getByTestId(chat.ios.transcript).tap();
      } else {
        await device.dismissKeyboard();
      }
    }
    await send.waitFor();
    return composer.inputValue();
  }

  async function readReplies(turn: Message) {
    const replies = repliesTo(turn);
    await replies.first().waitFor({ timeout: REPLY_TIMEOUT_MS });
    await working.waitFor({ state: "detached" });
    // The reply can be missing for a moment as the turn ends.
    await replies.first().waitFor();
    return replies.allTextContents();
  }

  async function sendAndRead(turn: Message) {
    const draftBeforeSend = await draft(turn);
    await send.tap();
    const replies = await readReplies(turn);
    return {
      draftBeforeSend,
      sent: await message(turn).allTextContents(),
      replies,
      draftAfterSend: await composer.inputValue(),
    };
  }

  return {
    composer,
    send,
    pairingPrompt,
    message,
    draft,
    readReplies,
    sendAndRead,
  };
}
