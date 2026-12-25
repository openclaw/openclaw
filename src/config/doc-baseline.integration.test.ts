import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { SENSITIVE_URL_HINT_TAG } from "@openclaw/net-policy/redact-sensitive-url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { withTestDir } from "../test-helpers/temp-dir.js";
import {
  type ConfigDocBaselineEntry,
  renderConfigDocBaselineArtifacts,
  writeConfigDocBaselineArtifacts,
} from "./doc-baseline.js";

vi.mock("./doc-baseline.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./doc-baseline.runtime.js")>();
  return {
    ...actual,
    collectBundledChannelConfigs: () => undefined,
  };
});

describe("config doc baseline integration", () => {
  let sharedRenderedPromise: Promise<
    Awaited<ReturnType<typeof renderConfigDocBaselineArtifacts>>
  > | null = null;
  let sharedByPathPromise: Promise<Map<string, ConfigDocBaselineEntry>> | null = null;
  let deterministicPair: {
    first: Awaited<ReturnType<typeof renderConfigDocBaselineArtifacts>>;
    second: Awaited<ReturnType<typeof renderConfigDocBaselineArtifacts>>;
  };

  beforeAll(async () => {
    const first = await getSharedRendered();
    deterministicPair = {
      first,
      second: await renderConfigDocBaselineArtifacts(first.baseline),
    };
  });

  function getSharedRendered() {
    sharedRenderedPromise ??= renderConfigDocBaselineArtifacts();
    return sharedRenderedPromise;
  }

  function getSharedByPath() {
    sharedByPathPromise ??= getSharedRendered().then(
      ({ baseline }) =>
        new Map(
          [...baseline.coreEntries, ...baseline.channelEntries, ...baseline.pluginEntries].map(
            (entry) => [entry.path, entry],
          ),
        ),
    );
    return sharedByPathPromise;
  }

  function requireEntry(
    byPath: Map<string, ConfigDocBaselineEntry>,
    entryPath: string,
  ): ConfigDocBaselineEntry {
    const entry = byPath.get(entryPath);
    if (!entry) {
      throw new Error(`expected config doc baseline entry for ${entryPath}`);
    }
    return entry;
  }

  it("is deterministic across repeated runs", async () => {
    const { first, second } = deterministicPair;

    expect(second.json.combined).toBe(first.json.combined);
    expect(second.json.core).toBe(first.json.core);
    expect(second.json.channel).toBe(first.json.channel);
    expect(second.json.plugin).toBe(first.json.plugin);
  }, 240_000);

  it("includes core, channel, and plugin config metadata", async () => {
    const byPath = await getSharedByPath();

    const gatewayToken = requireEntry(byPath, "gateway.auth.token");
    expect(gatewayToken.kind).toBe("core");
    expect(gatewayToken.sensitive).toBe(true);
    for (const entryPath of [
      "gateway.auth.trustedProxy.gitCoauthor",
      "gateway.auth.trustedProxy.gitCoauthor.nameHeader",
      "gateway.auth.trustedProxy.gitCoauthor.emailHeader",
      "gateway.auth.trustedProxy.gitCoauthor.emailVerifiedHeader",
    ]) {
      expect(requireEntry(byPath, entryPath).kind).toBe("core");
    }

    const telegramToken = requireEntry(byPath, "channels.telegram.botToken");
    expect(telegramToken.kind).toBe("channel");
    expect(telegramToken.sensitive).toBe(true);

    const twilioToken = requireEntry(byPath, "plugins.entries.voice-call.config.twilio.authToken");
    expect(twilioToken.kind).toBe("plugin");
    expect(twilioToken.sensitive).toBe(true);
  });

  it("preserves authored help and security metadata without inferred tags", async () => {
    const byPath = await getSharedByPath();
    const tokenEntry = byPath.get("gateway.auth.token");

    expect(tokenEntry?.help).toContain("Shared secret selected by gateway.auth.mode=token");
    expect(tokenEntry?.help).toContain("either auth.token or auth.password");
    expect(tokenEntry?.tags).toEqual([]);
    expect(requireEntry(byPath, "mcp.servers.*.url").tags).toContain(SENSITIVE_URL_HINT_TAG);
  });

  it("omits legacy hooks.internal.handlers from the generated baseline", async () => {
    const byPath = await getSharedByPath();

    expect(byPath.get("hooks.internal.handlers")).toBeUndefined();
    expect(byPath.get("hooks.internal.handlers.*.module")).toBeUndefined();
  });

  it("uses human-readable channel metadata for top-level channel sections", async () => {
    const byPath = await getSharedByPath();

    const discordEntry = requireEntry(byPath, "channels.discord");
    expect(discordEntry.label).toBe("Discord");
    expect(discordEntry.help).toBe("very well supported right now.");

    const msteamsEntry = requireEntry(byPath, "channels.msteams");
    expect(msteamsEntry.label).toBe("Microsoft Teams");
    expect(msteamsEntry.help).toBe("Teams SDK; enterprise support.");
    expect(msteamsEntry.label).not.toContain("@openclaw/");

    const matrixEntry = requireEntry(byPath, "channels.matrix");
    expect(matrixEntry.label).toBe("Matrix");
    expect(matrixEntry.help).toBe("open protocol; install the plugin to enable.");
    expect(matrixEntry.help).not.toContain("homeserver");
  });

  it("matches array help hints that still use [] notation", async () => {
    const byPath = await getSharedByPath();

    const keyPrefixEntry = requireEntry(byPath, "session.sendPolicy.rules.*.match.keyPrefix");
    expect(keyPrefixEntry.help).toContain(
      "prefer rawKeyPrefix when exact full-key matching is required",
    );
    expect(keyPrefixEntry.sensitive).toBe(false);
  });

  it("walks union branches for nested config keys", async () => {
    const byPath = await getSharedByPath();

    expect(requireEntry(byPath, "bindings.*").hasChildren).toBe(true);
    expect(requireEntry(byPath, "bindings.*.type").path).toBe("bindings.*.type");
    expect(requireEntry(byPath, "bindings.*.match.channel").path).toBe("bindings.*.match.channel");
    expect(requireEntry(byPath, "bindings.*.match.peer.id").path).toBe("bindings.*.match.peer.id");
  });

  it("merges tuple item branches from the bundled config schema", async () => {
    const byPath = await getSharedByPath();
    const rangePath = "models.providers.*.models.*.cost.tieredPricing.*.range";

    expect(requireEntry(byPath, rangePath).type).toBe("array");
    expect(requireEntry(byPath, `${rangePath}.*`).type).toBe("number");
  });

  async function prepareBudget(tempRoot: string) {
    const rendered = await getSharedRendered();
    const { coreEntries, channelEntries, pluginEntries } = rendered.baseline;
    const counts = {
      core: coreEntries.length,
      channel: channelEntries.length,
      plugin: pluginEntries.length,
    };
    const countsPath = path.join(tempRoot, "counts.json");
    await fs.writeFile(countsPath, JSON.stringify(counts));
    return { options: { repoRoot: tempRoot, countsPath, rendered }, counts };
  }

  it("supports check mode for stale hash files", async () => {
    await withTestDir({ prefix: "openclaw-config-doc-baseline-" }, async (tempRoot) => {
      const { options } = await prepareBudget(tempRoot);
      const initial = await writeConfigDocBaselineArtifacts(options);
      expect(initial.wrote).toBe(true);

      const current = await writeConfigDocBaselineArtifacts({ ...options, check: true });
      expect(current.changed).toBe(false);

      await fs.writeFile(
        path.join(tempRoot, "docs/.generated/config-baseline.sha256"),
        "0000000000000000000000000000000000000000000000000000000000000000  config-baseline.json\n",
        "utf8",
      );

      const stale = await writeConfigDocBaselineArtifacts({ ...options, check: true });
      expect(stale.changed).toBe(true);
      expect(stale.wrote).toBe(false);
    });
  });

  it("tightens shrinking budgets and requires an exact decision for each increase", async () => {
    await withTestDir({ prefix: "openclaw-config-doc-counts-" }, async (tempRoot) => {
      const { options, counts } = await prepareBudget(tempRoot);
      const read = async (): Promise<unknown> =>
        JSON.parse(await fs.readFile(options.countsPath, "utf8"));
      const budget = {
        core: counts.core - 1,
        channel: counts.channel + 1,
        plugin: counts.plugin - 1,
      };
      await fs.writeFile(options.countsPath, JSON.stringify(budget));

      const check = await writeConfigDocBaselineArtifacts({ ...options, check: true });
      expect(check.changed).toBe(true);
      expect(check.countViolations).toHaveLength(3);
      expect(check.countViolations[0]?.message).toContain(
        `core: current ${counts.core} > budget ${budget.core}; config surface grew`,
      );
      expect(check.countViolations[1]?.message).toContain("budget is stale");
      expect(await read()).toEqual(budget);

      const generated = await writeConfigDocBaselineArtifacts(options);
      expect(await read()).toEqual({ ...budget, channel: counts.channel });
      expect(generated.countViolations.map(({ kind }) => kind)).toEqual(["core", "plugin"]);
      expect(generated.countViolations[0]?.message).toContain(
        `--accept-growth=core:${counts.core}`,
      );

      const partial = await writeConfigDocBaselineArtifacts({
        ...options,
        acceptGrowth: [`core:${counts.core}`, `plugin:${counts.plugin + 1}`],
      });
      expect(await read()).toEqual({ ...counts, plugin: budget.plugin });
      expect(partial.countViolations.map(({ kind }) => kind)).toEqual(["plugin"]);

      await writeConfigDocBaselineArtifacts({
        ...options,
        acceptGrowth: [`plugin:${counts.plugin}`],
      });
      expect(await read()).toEqual(counts);
      expect((await writeConfigDocBaselineArtifacts({ ...options, check: true })).changed).toBe(
        false,
      );
    });
  });

  it("leaves missing or invalid budgets for recovery without updating the hash", async () => {
    await withTestDir({ prefix: "openclaw-config-doc-invalid-" }, async (tempRoot) => {
      const { options } = await prepareBudget(tempRoot);
      await fs.writeFile(options.countsPath, "{}");
      const invalid = await writeConfigDocBaselineArtifacts(options);
      expect(invalid.countBudgetError).toBeDefined();
      expect(await fs.readFile(options.countsPath, "utf8")).toBe("{}");
      await fs.unlink(options.countsPath);
      const missing = await writeConfigDocBaselineArtifacts(options);
      expect(missing.countBudgetError).toContain("missing");
      await expect(fs.stat(options.countsPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(missing.hashPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});
