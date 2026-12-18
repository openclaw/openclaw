import { promptComposerNotifications } from "./notifications-auto-prompt.ts";

export function promptOnForegroundSend(context: Parameters<typeof promptComposerNotifications>[0]) {
  const button = document.createElement("button");
  let bind: ReturnType<typeof promptComposerNotifications>;
  button.addEventListener("click", () => {
    bind = promptComposerNotifications(
      context,
      {
        connected: true,
        directComposerSend: true,
        message: "hello",
        hasAttachments: false,
        isCommand: false,
      },
      true,
    );
  });
  button.click();
  return bind;
}
