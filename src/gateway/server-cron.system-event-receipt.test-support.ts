export function createCronSystemEventMocks(
  enqueue: (text: string, opts?: unknown) => unknown,
  remove: () => boolean,
) {
  return {
    enqueueSystemEvent: enqueue,
    enqueueSystemEventWithReceipt(
      text: string,
      opts?: unknown,
      receipt?: { onSettled?: (adopted: boolean) => void },
    ) {
      const result = enqueue(text, opts);
      if (result === false || result === null) {
        return null;
      }
      receipt?.onSettled?.(true);
      return remove;
    },
  };
}
