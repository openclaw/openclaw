import type { MemorySearchConfigInput } from "./zod-schema.memory-search.js";

export type { MemoryExtraPath } from "../memory-host-sdk/host/types.js";

export type MemoryCitationsMode = "auto" | "on" | "off";

export type MemoryConfig = {
  citations?: MemoryCitationsMode;
  search?: MemorySearchConfig;
};

export type MemorySearchConfig = Omit<MemorySearchConfigInput, "store"> & {
  store?: NonNullable<MemorySearchConfigInput["store"]> & {
    cache?: {
      enabled?: boolean;
      maxEntries?: number;
    };
  };
};
