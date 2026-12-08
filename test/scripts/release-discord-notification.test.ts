import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const script = "scripts/notify-discord-release.sh";
const hasTools =
  process.platform === "linux" && spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;

function notify(kind: string, distTag: string, version: string, sourceId = "123456789012345678") {
  const dir = tempDirs.make("release-discord-");
  const log = join(dir, "requests");
  appendFileSync(log, "");
  writeFileSync(
    join(dir, "curl"),
    "#!/bin/bash\n" +
      'printf \'%s\n\' "${!#}" >> "$REQUEST_LOG"\n' +
      'jq -c . >> "$REQUEST_LOG"\n' +
      "jq -n --arg id \"$DISCORD_MESSAGE_ID\" '{id: $id}'\n",
    { mode: 0o755 },
  );
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: dir + delimiter + process.env.PATH,
      REQUEST_LOG: log,
      DISCORD_MESSAGE_ID: sourceId,
      TOKEN: "test-token",
      NOTIFICATION_KIND: kind,
      MAINTAINERS_CHANNEL: "1456744319972282449",
      DISCORD_CLAWTRIBUTORS_CHANNEL_ID: "111111111111111111",
      DISCORD_RELEASE_FEEDBACK_THREAD_ID: "222222222222222222",
      DISCORD_BETA_ROLE_ID: "333333333333333333",
      RELEASE_TAG: `v${version}`,
      NPM_DIST_TAG: distTag,
    },
  });
  const entries = readFileSync(log, "utf8").trim().split("\n");
  const requests = entries.flatMap((url, index) => {
    const payload = entries[index + 1];
    return index % 2 === 0 && url && payload ? [{ url, payload: JSON.parse(payload) }] : [];
  });
  return { result, requests };
}

describe.skipIf(!hasTools)("Discord release notification", () => {
  it.each([
    ["latest", "2026.12.6", "stable"],
    ["beta", "2026.12.6-beta.3", "beta"],
    ["extended-stable", "2026.11.33", "extended stable"],
  ])("announces a verified %s version in maintainers", (distTag, version, channel) => {
    const { result, requests } = notify("npm", distTag, version);
    expect(result.status, result.stderr).toBe(0);
    expect(requests).toEqual([
      {
        url: "https://discord.com/api/v10/channels/1456744319972282449/messages",
        payload: expect.objectContaining({
          content: `OpenClaw ${channel} release v${version} is live on npm!`,
          allowed_mentions: { parse: [] },
        }),
      },
    ]);
  });

  it("pings only the beta role and forwards the returned message ID as a native snapshot", () => {
    const { result, requests } = notify("beta", "beta", "2026.12.6-beta.3");
    expect(result.status, result.stderr).toBe(0);
    expect(requests).toEqual([
      {
        url: "https://discord.com/api/v10/channels/111111111111111111/messages",
        payload: expect.objectContaining({
          content: expect.stringContaining(
            "<@&333333333333333333>  `2026.12.6-beta.3` is live!\n\nGive it a spin and post any feedback here!: <#222222222222222222>",
          ),
          allowed_mentions: { parse: [], roles: ["333333333333333333"] },
        }),
      },
      {
        url: "https://discord.com/api/v10/channels/222222222222222222/messages",
        payload: expect.objectContaining({
          message_reference: {
            type: 1,
            channel_id: "111111111111111111",
            message_id: "123456789012345678",
          },
          allowed_mentions: { parse: [] },
        }),
      },
    ]);
  });

  it("does not forward when Discord fails to confirm the original post", () => {
    const { result, requests } = notify("beta", "beta", "2026.12.6-beta.3", "");
    expect(result.status).not.toBe(0);
    expect(requests).toHaveLength(1);
  });
});
