import { createStaleWhileRevalidateCache } from "openclaw/plugin-sdk/collection-runtime";

export const feishuGroupNameCache = createStaleWhileRevalidateCache<{
  name?: string;
  chatMode?: string;
}>({
  maxEntries: 500,
  maxPending: Infinity,
  ttlMs: 30 * 60_000,
});
