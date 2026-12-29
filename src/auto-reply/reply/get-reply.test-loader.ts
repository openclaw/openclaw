import { importFreshModule } from "../../plugin-sdk/test-fixtures.js";

type GetReplyModule = typeof import("./get-reply.js");

const cachedGetReplyModulePromises = new Map<string, Promise<GetReplyModule>>();

export async function loadGetReplyModuleForTest(options?: {
  cacheKey?: string;
  fresh?: boolean;
}): Promise<GetReplyModule> {
  if (options?.fresh) {
    return await importFreshModule<GetReplyModule>(import.meta.url, "./get-reply.js");
  }
  const cacheKey = options?.cacheKey ?? import.meta.url;
  let cached = cachedGetReplyModulePromises.get(cacheKey);
  if (!cached) {
    cached = import("./get-reply.js");
    cachedGetReplyModulePromises.set(cacheKey, cached);
  }
  return await cached;
}
