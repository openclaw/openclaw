import { expect, it } from "vitest";
import { appendInterruptedTurnMessage } from "../../../packages/agent-core/src/turn-interruption.js";
import { renderFileContextBlock } from "../../media/file-context.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { frameUntrustedExecOutput } from "../bash-tools.exec-approval-output.js";
import type { AgentMessage } from "../runtime/index.js";
import { wrapPromptDataBlock } from "../sanitize-for-prompt.js";

const { fitCodexMissedHistory } = await loadBundledPluginFacade<{
  fitCodexMissedHistory: (
    rows: readonly AgentMessage[],
    maxChars: number,
  ) => { rows: AgentMessage[] } | undefined;
}>({ pluginId: "codex", artifactBasename: "test-api.js" });

const data = "Synthetic data.\n".repeat(30).trim();
const interrupted: AgentMessage[] = [];
await appendInterruptedTurnMessage(interrupted, () => {});
const [stopped] = interrupted;
const stoppedNote =
  stopped?.role === "custom" && typeof stopped.content === "string" ? stopped.content : "";

it.each([
  ["an attached file", renderFileContextBlock({ filename: "notes.txt", content: data })],
  ["prompt data", wrapPromptDataBlock({ label: "Result", text: data }).slice("Result:\n".length)],
  ["external content", wrapExternalContent(data, { source: "email", includeWarning: false })],
  ["external content with its warning", wrapExternalContent(data, { source: "webhook" })],
  ["command output", frameUntrustedExecOutput(data)],
  ["the note about a stopped turn", stoppedNote],
])("shortened Codex history never contains a part of %s", (_name, frame) => {
  const request = "Please check this.";
  const after = "Thanks. ".repeat(40).trim();
  const text = `${request}\n\n${frame}\n\n${after}`;
  const start = text.indexOf(frame);
  const opening = Math.max(0, frame.indexOf("<<<"));
  const lineBreaks = [...frame.matchAll(/\n/gu)]
    .filter(({ index }) => index > opening)
    .map(({ index }) => start + index);
  const seen = { before: 0, after: 0 };
  for (let maxChars = 60; maxChars < text.length; maxChars++) {
    for (const split of [text.length, lineBreaks[maxChars % lineBreaks.length]!]) {
      const content = [text.slice(0, split), text.slice(split + 1)].map((block) => ({
        type: "text" as const,
        text: block,
      }));
      const joined = content
        .map((block) => block.text.trim())
        .filter(Boolean)
        .join("\n");
      const rows =
        fitCodexMissedHistory([{ role: "user", content, timestamp: 1 }], maxChars)?.rows ?? [];
      const delivered = JSON.stringify(rows).includes(request)
        ? (rows.at(-1) as { content: Array<{ text: string }> }).content
            .map((block) => block.text)
            .join("\n")
        : request;
      const kept = delivered.replace(/\n\[truncated \d+ chars\]$/u, "");
      expect(joined.startsWith(kept)).toBe(true);
      expect(kept === request || kept.length >= joined.indexOf(after) - 2).toBe(true);
      seen[kept === request ? "before" : "after"]++;
    }
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(100);
});
