import { expect, it } from "vitest";
import { resolvePluginUpdateHint } from "./plugin-update-hint.js";

const offline =
  "Stop the Gateway, run `openclaw --profile work plugins update demo`, then start the Gateway again, even if the update fails.";
const online = (target: string) =>
  `Run \`openclaw --profile work plugins install ${target} --force --no-enable\`.`;

it.each([
  { record: { source: "npm", spec: "@acme/demo" }, text: online("npm:@acme/demo") },
  { record: { source: "npm", spec: "@acme/demo@latest" }, text: online("npm:@acme/demo@latest") },
  { record: { source: "npm", spec: "@acme/demo@beta" }, text: offline },
  { record: { source: "npm", spec: "@openclaw/whatsapp@latest" }, text: offline },
  { record: { source: "clawhub", spec: "clawhub:demo" }, text: offline },
  { record: { source: "npm", spec: "demo~x" }, text: online("'npm:demo~x'") },
  {
    record: { source: "npm", spec: "@acme/demo@1.0.0" },
    targetVersion: "1.1.0",
    text: online("npm:@acme/demo@1.1.0"),
  },
  {
    record: { source: "clawhub", spec: "clawhub:demo@1.0.0" },
    targetVersion: "1.1.0",
    text: online("clawhub:demo@1.1.0"),
  },
  {
    record: { source: "npm", spec: "@acme/demo@1.0.0" },
    text: "Plugin demo is pinned to @acme/demo@1.0.0; reinstalling it keeps that version. To change the pin, install the version you want from npm:@acme/demo with `--force --no-enable`.",
  },
  {
    record: { source: "clawhub", spec: "clawhub:demo", clawhubUrl: "https://hub.example.test" },
    text: offline,
  },
  { record: { source: "git", spec: "git:https://example.test/demo.git" }, text: offline },
  {
    record: { source: "path", spec: "/work/demo" },
    text: "Plugin demo was installed from a local folder, so OpenClaw cannot update it. Update that copy, then install it again.",
  },
  { record: { source: "marketplace", spec: "demo" }, text: offline },
  { record: { source: "npm", spec: "demo; echo unsafe" }, text: offline },
  { record: undefined, text: offline },
  {
    // Renamed to fish-audio-speech: an install would leave the new id disabled.
    pluginId: "fish-audio",
    record: { source: "npm", spec: "@openclaw/fish-audio-speech@2026.7.2-beta.7" },
    targetVersion: "2026.12.17",
    text: offline.replace("demo", "@openclaw/fish-audio-speech@2026.12.17"),
  },
  {
    pluginId: "fish-audio",
    record: { source: "npm", spec: "@openclaw/fish-audio-speech@2026.7.2-beta.7" },
    text: offline.replace("demo", "fish-audio"),
  },
] as const)(
  "prints an update that works while the Gateway runs: $record",
  ({ text, ...params }) => {
    expect(
      resolvePluginUpdateHint({ pluginId: "demo", env: { OPENCLAW_PROFILE: "work" }, ...params })
        .text,
    ).toBe(text);
  },
);
