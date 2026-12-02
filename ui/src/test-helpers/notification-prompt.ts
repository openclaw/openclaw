import { promptComposerNotifications } from "../app/notifications-auto-prompt.ts";

/** Exercise notification prompting during the same click event as a composer send. */
export function promptComposerFromClick(
  context: Parameters<typeof promptComposerNotifications>[0],
  afterReply: boolean,
) {
  let bind: ReturnType<typeof promptComposerNotifications>;
  const button = document.createElement("button");
  button.addEventListener(
    "click",
    () => {
      bind = promptComposerNotifications(
        context,
        {
          connected: true,
          directComposerSend: true,
          message: "hello",
          hasAttachments: false,
          isCommand: false,
        },
        afterReply,
      );
    },
    { once: true },
  );
  button.click();
  return bind;
}
