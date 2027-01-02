export const MODEL_SNAPSHOT_CUSTOM_TYPE = "model-snapshot";
export type ModelSnapshotEntry = {
  timestamp: number;
  provider?: string;
  modelApi?: string | null;
  modelId?: string;
};
type ModelSnapshotSourceEntry = {
  type: string;
  customType?: string;
  data?: unknown;
};

export function findLastModelSnapshot(
  entries: readonly ModelSnapshotSourceEntry[],
): ModelSnapshotEntry | null {
  const entry = entries.findLast(
    ({ type, customType, data }) =>
      type === "custom" &&
      customType === MODEL_SNAPSHOT_CUSTOM_TYPE &&
      data &&
      typeof data === "object",
  );
  // SAFETY: replay history writes model-snapshot custom entries with this payload contract.
  return (entry?.data as ModelSnapshotEntry | undefined) ?? null;
}

export function isSameModelSnapshot(a: ModelSnapshotEntry, b: ModelSnapshotEntry): boolean {
  return (["provider", "modelApi", "modelId"] as const).every(
    (field) => (a[field] ?? "") === (b[field] ?? ""),
  );
}
