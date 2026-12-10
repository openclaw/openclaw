import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyEmbeddedAttemptToolsAllow } from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createAccountCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { cronJobNeedsCreatorReauthorization, resolveCronRunToolsAllow } from "./tools-allow.js";

describe("cron job creator reauthorization detection", () => {
  const accountPolicy = createAccountCronScheduledToolPolicy({
    ownerSessionKey: "agent:ailybot:telegram:direct:alex",
    ownerAccountId: "ailybot",
  });
  const base = {
    payload: { kind: "agentTurn" as const, toolsAllow: ["exec"] as string[] },
    scheduledToolPolicy: accountPolicy,
    owner: { sessionKey: "agent:ailybot:telegram:direct:alex", accountId: "ailybot" },
  };

  it("flags a DM-key account job with no recorded origin", () => {
    expect(cronJobNeedsCreatorReauthorization({ job: base })).toBe(true);
    expect(
      cronJobNeedsCreatorReauthorization({ job: { ...base, toolsAllowProvenance: undefined } }),
    ).toBe(true);
  });

  it("does not flag a job with a recorded external creator origin", () => {
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          toolsAllowProvenance: { callerOrigin: { kind: "external", channel: "telegram" } },
        },
      }),
    ).toBe(false);
  });

  it("does not flag a job with a recorded local creator origin", () => {
    const localOriginJob = {
      ...base,
      toolsAllowProvenance: { callerOrigin: { kind: "local" as const } },
    };
    expect(cronJobNeedsCreatorReauthorization({ job: localOriginJob })).toBe(false);
  });

  it("does not flag a group-key owner (the key resolves a channel)", () => {
    const groupPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:ailybot:telegram:group:-1004461251264",
      ownerAccountId: "ailybot",
    });
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: groupPolicy,
          owner: {
            sessionKey: "agent:ailybot:telegram:group:-1004461251264",
            accountId: "ailybot",
          },
        },
      }),
    ).toBe(false);
  });

  it("does not flag trusted-mode jobs or the default account", () => {
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: { version: 1, mode: "trusted" },
          owner: { sessionKey: "agent:ailybot:telegram:direct:alex", accountId: "ailybot" },
        },
      }),
    ).toBe(false);
    const defaultPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:main:telegram:direct:alex",
      ownerAccountId: "default",
    });
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: defaultPolicy,
          owner: { sessionKey: "agent:main:telegram:direct:alex", accountId: "default" },
        },
      }),
    ).toBe(false);
  });

  it("does not flag jobs without a tool cap", () => {
    expect(
      cronJobNeedsCreatorReauthorization({ job: { ...base, payload: { kind: "agentTurn" } } }),
    ).toBe(false);
  });

  it("flags a retained cap only when the job still constructs agent tools", () => {
    const command = { ...base, payload: { kind: "command", argv: ["true"], toolsAllow: ["exec"] } };
    expect(cronJobNeedsCreatorReauthorization({ job: command })).toBe(false);
    expect(
      cronJobNeedsCreatorReauthorization({
        job: { ...command, trigger: { script: "return { fire: false };" } },
      }),
    ).toBe(true);
  });
});

it("keeps an exact cap from widening when a plugin's id matches a granted name", () => {
  useNoBundledPlugins();
  const root = makePluginLoaderTempDir();
  const notes = writePlugin({ id: "notes", dir: path.join(root, "notes"), body: "" });
  const manifest = path.join(notes.dir, "openclaw.plugin.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(manifest, "utf-8")),
      contracts: { tools: ["notes_delete"] },
    }),
  );
  const config: OpenClawConfig = { plugins: { load: { paths: [notes.file] } } };
  setGatewayPluginMetadataSnapshot(
    loadPluginMetadataSnapshot({ config, workspaceDir: root, env: process.env }),
    { config, env: process.env },
  );
  const tools = ["knowledge_status", "skills_read", "notes", "notes_delete"].map((name) => ({
    name,
  }));
  const surface = (toolsAllowExact?: true) =>
    applyEmbeddedAttemptToolsAllow(
      tools,
      resolveCronRunToolsAllow({
        payload: {
          kind: "agentTurn",
          message: "Run.",
          toolsAllow: ["knowledge_status", "skills_read", "notes"],
          ...(toolsAllowExact && { toolsAllowExact }),
        },
      }),
      { toolMeta: (tool) => (tool.name === "notes_delete" ? { pluginId: "notes" } : undefined) },
    ).map((tool) => tool.name);
  try {
    expect(surface(true)).toEqual(["knowledge_status", "skills_read"]);
    expect(surface()).toEqual(["knowledge_status", "skills_read", "notes_delete"]);
  } finally {
    clearCurrentPluginMetadataSnapshot();
    resetPluginLoaderTestStateForTest();
    cleanupPluginLoaderFixturesForTest();
  }
});
