export function sessionPreviewReadLimits(maxItems: number) {
  const initialMaxEvents = Math.min(256, Math.max(64, Math.ceil(maxItems) * 4));
  return [
    { maxEvents: initialMaxEvents, maxBytes: 1024 * 1024 },
    {
      maxEvents: Math.min(2048, Math.max(1024, initialMaxEvents * 8, Math.ceil(maxItems))),
      maxBytes: 8 * 1024 * 1024,
    },
  ];
}

export function isSessionPreviewComplete(
  itemCount: number,
  maxItems: number,
  hasOlderEvents: boolean,
) {
  return itemCount >= maxItems || !hasOlderEvents;
}
