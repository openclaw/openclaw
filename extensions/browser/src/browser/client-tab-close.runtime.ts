import {
  browserClientTimeout,
  requestBrowserJson,
  type BrowserClientTarget,
} from "./client-request.js";

export async function browserCloseTabByRawTargetId(
  baseUrl: BrowserClientTarget,
  targetId: string,
  opts?: { profile?: string },
): Promise<void> {
  const path = `/tabs/${encodeURIComponent(targetId)}?targetIdMode=raw`;
  await requestBrowserJson(baseUrl, path, {
    profile: opts?.profile,
    method: "DELETE",
    timeoutMs: browserClientTimeout(baseUrl, undefined, 5000),
  });
}
