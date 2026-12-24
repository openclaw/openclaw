export const splitChatConstruction =
  !document.documentElement.hasAttribute("data-openclaw-warm-frame") &&
  !navigator.userAgent.includes("Firefox/");

export function yieldChatTask(): Promise<void> {
  // SAFETY: scheduler.yield is optional in supported browsers.
  const scheduler = (globalThis as typeof globalThis & { scheduler?: { yield?(): Promise<void> } })
    .scheduler;
  return (
    scheduler?.yield?.() ??
    new Promise<void>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      // eslint-disable-next-line unicorn/prefer-add-event-listener
      port1.onmessage = () => {
        port1.close();
        port2.close();
        resolve();
      };
      port2.postMessage(undefined);
    })
  );
}
