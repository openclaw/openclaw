import { z } from "zod";
import { getOptionalBrowserStateRuntime } from "../browser-runtime-state.js";
import { isOperatorOnlyBrowserPageUrl } from "../browser/cdp-target-filter.js";
import type { BrowserTabsResult } from "../browser/client.types.js";
import { resolveBrowserSessionKey } from "../browser/session-tab-identity.js";
import * as registry from "../browser/session-tab-registry.js";
import { resolveBrowserTabOrThrow } from "../browser/target-id.js";

export async function handoffBrowserTab(params: {
  target: string;
  sessionKey: string;
  tabs: BrowserTabsResult["tabs"];
  profile?: string;
  defaultProfile?: string;
  assertCurrent: () => void;
}) {
  const tab = resolveBrowserTabOrThrow(params.target, params.tabs);
  if (
    !params.profile ||
    params.profile !== params.defaultProfile ||
    tab.urlUnavailableReason ||
    isOperatorOnlyBrowserPageUrl(tab.url)
  ) {
    throw new Error("Tab handoff requires a regular tab on the default Gateway profile");
  }
  const runtime = getOptionalBrowserStateRuntime() ?? undefined;
  const assertCurrent = () => {
    params.assertCurrent();
    for (const dashboard of runtime?.sessionDashboards?.values() ?? []) {
      if (
        dashboard.definition.profile === params.profile &&
        (dashboard.page?.targetId === tab.targetId || (!dashboard.page && !dashboard.paused))
      ) {
        throw new Error("Isolated dashboard tabs are not eligible for handoff");
      }
    }
  };
  await registry.handoffManagedSessionBrowserTab({
    sessionKey: params.sessionKey,
    targetId: tab.targetId,
    profile: params.profile,
    aliases: [tab.tabId, tab.label].filter((alias): alias is string => Boolean(alias)),
    authority: { runtime, assertCurrent },
  });
  return { targetId: tab.targetId, sessionKey: params.sessionKey };
}

export const browserTabScopeSchema = z.strictObject({
  sessionKey: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine(
      (value) => Boolean(resolveBrowserSessionKey(value)),
      "Browser tab scope requires an agent-qualified session key",
    ),
  referencedTabs: z
    .array(
      z
        .strictObject({
          target: z.enum(["host", "node"]),
          node: z.string().trim().min(1).max(256).optional(),
          profile: z.string().trim().min(1).optional(),
          targetId: z.string().trim().min(1),
        })
        .refine((tab) => tab.target === "node" || tab.node === undefined),
    )
    .max(64)
    .optional(),
});
