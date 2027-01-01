import type { PluginCompatRecord } from "./types.js";

export const CHANNEL_PAIRING_COMPAT_RECORD = {
  code: "channel-pairing-sync-allowlist",
  status: "removal-pending",
  owner: "sdk",
  deprecated: "2026-10-03",
  warningStarts: "2026-10-03",
  removeAfter: "2026-12-31",
  replacement:
    "Await readChannelAllowFromStore from channel-pairing. The released synchronous reader retains its signature and native behavior through 2026-12-31; removal is pending until a published-plugin artifact sweep confirms migration.",
  docsPath: "/plugins/sdk-migration/compatibility-policy#channel-pairing-allowlists",
  surfaces: ["openclaw/plugin-sdk/channel-pairing.readChannelAllowFromStoreSync"],
  diagnostics: [
    "TypeScript @deprecated annotation and migration documentation; bounded capability-family warnings on legacy preparation",
  ],
} as const satisfies PluginCompatRecord;
