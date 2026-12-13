export type StorageProvider = {
  id: string;
  label: string;
  validateSettings?: (settings: Readonly<Record<string, unknown>>) => string | undefined;
  describeTarget?: (settings: Readonly<Record<string, unknown>>) => string | undefined;
  open: (params: StorageProviderOpenParams) => Promise<StorageBackend>;
};

export type StorageProviderOpenParams = {
  locationName: string;
  settings: Readonly<Record<string, unknown>>;
  resolveSecret: (ref: unknown) => Promise<string>;
  signal?: AbortSignal;
};

export type StorageObjectInfo = { key: string; sizeBytes: number; modifiedAt?: number };

export type StorageBackend = {
  displayTarget: string;
  probe: (opts?: { signal?: AbortSignal }) => Promise<{ freeBytes?: number; totalBytes?: number }>;
  putObject: (
    key: string,
    body: AsyncIterable<Uint8Array>,
    opts: { sizeBytes?: number; signal?: AbortSignal },
  ) => Promise<{ sizeBytes: number }>;
  getObject: (
    key: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<AsyncIterable<Uint8Array> | undefined>;
  statObject: (
    key: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<StorageObjectInfo | undefined>;
  listObjects: (
    prefix: string,
    opts?: { signal?: AbortSignal },
  ) => AsyncIterable<StorageObjectInfo>;
  deleteObject: (key: string, opts?: { signal?: AbortSignal }) => Promise<void>;
  close?: () => Promise<void>;
};
