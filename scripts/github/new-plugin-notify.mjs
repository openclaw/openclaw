import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import timers from "node:timers/promises";

const SUPPRESS_EMBEDS = 1 << 2;
const repository = "openclaw/openclaw";
const sha = /^[0-9a-f]{40}$/u;

class NotificationError extends Error {}

function discordText(value, limit) {
  return String(value ?? "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/[\\`*_~|<>[\]]/gu, "")
    .trim()
    .slice(0, limit);
}

// A rename or move keeps the plugin's identity; only brand-new manifests are new plugins.
function addedPlugins(before, after) {
  const paths = execFileSync(
    "git",
    [
      "diff",
      "--name-only",
      "--diff-filter=A",
      "-z",
      before,
      after,
      "--",
      "extensions/*/openclaw.plugin.json",
    ],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter((path) => /^extensions\/[^/]+\/openclaw\.plugin\.json$/u.test(path));
  return paths.map((path) => {
    const directory = path.split("/")[1];
    let manifest = {};
    try {
      manifest = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      console.warn(`::warning::${path} is not readable JSON; announcing its directory name.`);
    }
    return {
      directory,
      id: discordText(manifest.id || directory, 80),
      name: discordText(manifest.name || manifest.id || directory, 80),
      description: discordText(manifest.description, 300),
    };
  });
}

async function post(url, token, body) {
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // The enforced nonce makes Discord return the first message for a retried send.
    }
    if (response?.ok) {
      return;
    }
    const retryable = !response || response.status === 429 || response.status >= 500;
    if (!retryable || attempt === 2) {
      throw new NotificationError(
        "Discord notification failed; check the Barnacle bot token, channel ID and channel access.",
      );
    }
    let retryDelay = 1_000 * (attempt + 1);
    if (response?.status === 429) {
      const retryAfter = Number((await response.json().catch(() => null))?.retry_after);
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        if (retryAfter > 30) {
          throw new NotificationError("Discord rate limit exceeds the notification retry budget.");
        }
        retryDelay = Math.max(retryDelay, Math.ceil(retryAfter * 1_000));
      }
    }
    await timers.setTimeout(retryDelay);
  }
}

async function main() {
  const before = process.env.BEFORE_SHA;
  const after = process.env.AFTER_SHA;
  if (!sha.test(before ?? "") || !sha.test(after ?? "") || /^0+$/u.test(before)) {
    console.log("No comparable previous main commit; no plugin notification is needed.");
    return;
  }
  const plugins = addedPlugins(before, after);
  if (plugins.length === 0) {
    console.log("No new plugins were merged.");
    return;
  }
  const token = process.env.BARNACLE_DISCORD_BOT_TOKEN;
  const channel = process.env.DISCORD_MAINTAINERS_CHANNEL_ID;
  if (!token || !/^\d{1,20}$/u.test(channel ?? "")) {
    throw new NotificationError(
      "Set BARNACLE_DISCORD_BOT_TOKEN and DISCORD_MAINTAINERS_CHANNEL_ID repository secrets.",
    );
  }
  const header = `🧩 **New plugin alert!** ${plugins.length === 1 ? "A new plugin was" : `${plugins.length} new plugins were`} merged into main:`;
  const footer = `[**View commit ↗**](https://github.com/${repository}/commit/${after})`;
  const entries = plugins.map(({ directory, id, name, description }) => {
    const link = `https://github.com/${repository}/tree/main/extensions/${encodeURIComponent(directory)}`;
    return { line: `• [**${name}**](${link}) (\`${id}\`)`, description };
  });
  const limit = 2_000;
  const detailed = [
    header,
    ...entries.map(({ line, description }) => (description ? `${line} — ${description}` : line)),
    footer,
  ].join("\n");
  let content = detailed;
  if (detailed.length > limit) {
    // Drop descriptions first, then reserve room for the commit link and overflow count.
    const summary = (count) => `… and ${count} more (see commit).`;
    const lines = [header];
    let length = header.length + footer.length + 1;
    for (const { line } of entries) {
      const remaining = entries.length - lines.length;
      const reserve = remaining > 0 ? summary(remaining).length + 1 : 0;
      if (length + line.length + 1 + reserve > limit) {
        lines.push(summary(remaining + 1));
        break;
      }
      lines.push(line);
      length += line.length + 1;
    }
    content = [...lines, footer].join("\n");
  }
  await post(`https://discord.com/api/v10/channels/${channel}/messages`, token, {
    content,
    flags: SUPPRESS_EMBEDS,
    allowed_mentions: { parse: [] },
    nonce: `plugin-${after.slice(0, 18)}`,
    enforce_nonce: true,
  });
  console.log(`Announced ${plugins.length} new plugin(s).`);
}

try {
  await main();
} catch (error) {
  // Never emit request errors or response bodies; they can echo credentials.
  console.error(
    `::error::${error instanceof NotificationError ? error.message : "New plugin notification failed; check the workflow configuration."}`,
  );
  process.exitCode = 1;
}
