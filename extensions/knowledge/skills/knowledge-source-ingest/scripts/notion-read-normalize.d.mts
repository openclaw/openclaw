export type NotionRow = { id: string; sha256: string; occurred_at: string };
export function prepareNotionDocument(
  text: string,
  edited?: string,
): { filename: string; content: string; row?: NotionRow } | undefined;
export function prepareNotionSnapshot(
  snapshot: { sourceKey: string; start: string; end: string },
  items: NotionRow[],
): { filename: string; content: string };
