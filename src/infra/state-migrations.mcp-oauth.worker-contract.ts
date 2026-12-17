export type PreparedLegacyMcpOAuthImport = {
  sourceKey: string;
  sourcePath: string;
  storeKey: string;
  sourceSha256: string;
  sourceSizeBytes: number;
  store: Record<string, unknown>;
  now: number;
};

export type LegacyMcpOAuthImportResult = { sourceKey: string; imported: boolean };
