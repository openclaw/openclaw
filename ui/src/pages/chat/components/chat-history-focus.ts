export function handoffRetiringChatHistoryAction(
  action: HTMLButtonElement,
  conversation: () => HTMLElement | null | undefined,
): () => void {
  return () => {
    const document = action.ownerDocument;
    if (document.activeElement !== action) {
      return;
    }
    document.defaultView?.requestAnimationFrame(() => {
      if (!action.isConnected && document.activeElement === document.body) {
        const target = conversation();
        if (target?.isConnected) {
          target.focus({ preventScroll: true });
        }
      }
    });
  };
}
