import type { MemoryPluginCapability } from "openclaw/plugin-sdk/memory-host-core";

export type MemoryProviderRuntime = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type MemoryProviderOpenResult = Awaited<ReturnType<MemoryProviderRuntime["open"]>>;
type MemoryProviderHandle = NonNullable<MemoryProviderOpenResult["provider"]>;
type MemorySearchPage = Awaited<ReturnType<MemoryProviderHandle["search"]>>;

export type MemoryCallerContext = Parameters<MemoryProviderRuntime["open"]>[0]["context"];
export type MemoryReference = Parameters<MemoryProviderHandle["get"]>[0]["reference"];
export type MemorySearchRequest = Parameters<MemoryProviderHandle["search"]>[0];
export type MemoryStoreRequest = Parameters<NonNullable<MemoryProviderHandle["store"]>>[0];
export type MemoryStoreResult = Awaited<ReturnType<NonNullable<MemoryProviderHandle["store"]>>>;
export type MemoryStoreFieldRequirement = NonNullable<
  MemoryProviderHandle["capabilities"]["storeFields"]
>[number];
export type MemoryCitation = NonNullable<MemorySearchPage["hits"][number]["citations"]>[number];
