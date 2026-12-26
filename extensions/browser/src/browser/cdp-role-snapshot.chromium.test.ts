import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test-support.js";
import { snapshotRoleViaCdpSession } from "./cdp-role-snapshot.js";
import { withChromiumPage } from "./pw-chromium.test-support.js";
import { collectSnapshotUrls } from "./pw-snapshot-page.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.env.OPENCLAW_BROWSER_SNAPSHOT_E2E === "1")(
  "masks only the captured anchor after URL deduplication, not identical display text",
  async () => {
    await withChromiumPage(
      tempDirs.make("openclaw-cdp-links-"),
      `<input type="password" value="RiverSpruce">
       <span id="secret" hidden>RiverSpruce</span>
       <a href="https://example.test/public">River ↗</a>
       <a href="https://example.test/public" hidden>Duplicate</a>
       <a href="https://example.test/private" aria-labelledby="secret">River <span aria-hidden="true">↗</span></a>`,
      async ({ page, context }) => {
        const session = await context.newCDPSession(page);
        const { snapshot } = await snapshotRoleViaCdpSession({
          send: session.send.bind(session),
          urlEntries: await collectSnapshotUrls(page),
        });
        expect(snapshot.split("Links:\n")[1]).toBe(
          "1. River ↗ -> https://example.test/public\n2. [redacted] -> https://example.test/private",
        );
      },
    );
  },
);
