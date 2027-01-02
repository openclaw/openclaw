import { describe, expect, it } from "vitest";
import {
  normalizeCronCompletionText,
  resolveAdmittedCronCompletionStatus,
  resolveCronCompletionStatus,
} from "./completion-status.js";

describe("resolveAdmittedCronCompletionStatus", () => {
  it("fails a stale-suppressed required delivery so the one-shot is retained (#131491)", () => {
    expect(resolveAdmittedCronCompletionStatus({ delivery: {} }, "ok", "not-delivered")).toBe(
      "failed",
    );
  });

  it("keeps intentional silence successful without claiming delivery", () => {
    expect(
      resolveAdmittedCronCompletionStatus({ delivery: {} }, "ok", "not-delivered", "silent"),
    ).toBe("succeeded");
  });

  it("keeps delivered and error outcomes unchanged", () => {
    expect(resolveAdmittedCronCompletionStatus({ delivery: {} }, "ok", "delivered")).toBe(
      "succeeded",
    );
    expect(resolveAdmittedCronCompletionStatus({ delivery: {} }, "error", "not-delivered")).toBe(
      "failed",
    );
    expect(resolveAdmittedCronCompletionStatus({ delivery: {} }, "ok", "unknown")).toBe("unknown");
    expect(resolveAdmittedCronCompletionStatus({ delivery: {} }, "ok", "not-requested")).toBe(
      "succeeded",
    );
  });
});

describe("resolveCronCompletionStatus", () => {
  it("resolves legacy stored facts without a required-delivery contract", () => {
    expect(resolveCronCompletionStatus({ status: "ok", deliveryStatus: "not-requested" })).toBe(
      "succeeded",
    );
    expect(resolveCronCompletionStatus({ status: "ok", delivered: true })).toBe("succeeded");
    expect(resolveCronCompletionStatus({ status: "ok", deliveryStatus: "not-delivered" })).toBe(
      "unknown",
    );
  });
});

describe("normalizeCronCompletionText", () => {
  it.each([
    { label: "plain text", input: "Backup complete" },
    { label: "backtick fenced report", input: "```\nBackup complete\n```" },
    { label: "language-tagged fenced JSON", input: '```json\n{"status":"ok"}\n```' },
    { label: "tilde fenced report", input: "~~~text\nBackup complete\n~~~" },
    { label: "blockquoted fenced report", input: "> ```\n> Backup complete\n> ```" },
    { label: "list-nested fenced report", input: '- ```json\n  {"status":"ok"}\n  ```' },
    { label: "ordered list-nested fenced report", input: "1. ```\n   Backup complete\n   ```" },
    { label: "four-backtick fenced report", input: "````md\n```nested```\n````" },
    { label: "single-line triple-backtick report", input: "```Backup complete```" },
    { label: "header-only markdown table", input: "| Backup complete |\n| --- |" },
    { label: "formatted header-only markdown table", input: "| **Backup complete** |\n| --- |" },
    {
      label: "header and body markdown table",
      input: "| Service | Status |\n| --- | --- |\n| API | OK |",
    },
    { label: "blockquoted header-only markdown table", input: "> | Backup complete |\n> | --- |" },
    { label: "list-nested header-only markdown table", input: "- | Backup complete |\n  | --- |" },
    { label: "task-list report", input: "- [x] Backup complete" },
    {
      label: "heartbeat prefix before header-only table",
      input: "HEARTBEAT_OK\n\n| Backup complete |\n| --- |",
    },
    {
      label: "heartbeat prefix before fenced report",
      input: "HEARTBEAT_OK\n\n```\nBackup complete\n```",
    },
    { label: "image-only HTTPS report", input: "![](https://example.test/backup-chart.png)" },
    { label: "image-only HTTP report", input: "![](http://example.test/backup-chart.png)" },
    {
      label: "image-only base64 PNG report",
      input: "![](data:image/png;base64,iVBORw0KGgo=)",
    },
    {
      label: "image-only base64 SVG report",
      input: "![](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)",
    },
    {
      label: "reference-style image-only report",
      input: "![][chart]\n\n[chart]: https://example.test/backup-chart.png",
    },
    {
      label: "linked image-only report",
      input: "[![](https://example.test/backup-chart.png)](https://example.test/dashboard)",
    },
    {
      label: "table-cell image-only report",
      input: "| ![](https://example.test/backup-chart.png) |\n| --- |",
    },
    {
      label: "list-nested image-only report",
      input: "- ![](https://example.test/backup-chart.png)",
    },
    {
      label: "blockquoted image-only report",
      input: "> ![](https://example.test/backup-chart.png)",
    },
    {
      label: "heartbeat prefix before image-only report",
      input: "HEARTBEAT_OK\n\n![](https://example.test/backup-chart.png)",
    },
    {
      label: "heartbeat alt text on renderable image",
      input: "![HEARTBEAT_OK](https://example.test/backup-chart.png)",
    },
    {
      label: "heartbeat and silent markers before renderable image",
      input: "HEARTBEAT_OK\nNO_REPLY\n![](https://example.test/backup-chart.png)",
    },
    {
      label: "heartbeat and silent markers before real report",
      input: "HEARTBEAT_OK\nNO_REPLY\n\nBackup complete",
    },
    {
      label: "silent marker before real report",
      input: "NO_REPLY\n\nBackup complete",
    },
  ])("preserves visible content for $label", ({ input }) => {
    expect(normalizeCronCompletionText(input)).toBeDefined();
  });

  it.each([
    { label: "empty string", input: "" },
    { label: "whitespace only", input: "   \n\t  " },
    { label: "bare heartbeat token", input: "HEARTBEAT_OK" },
    { label: "formatted heartbeat token", input: "**HEARTBEAT_OK**" },
    { label: "quoted heartbeat token", input: "> `HEARTBEAT_OK`" },
    { label: "fenced heartbeat token", input: "```\nHEARTBEAT_OK\n```" },
    { label: "blockquoted fenced heartbeat token", input: "> ```\n> HEARTBEAT_OK\n> ```" },
    { label: "list-nested fenced heartbeat token", input: "- ```\n  HEARTBEAT_OK\n  ```" },
    { label: "single-line fenced heartbeat token", input: "```HEARTBEAT_OK```" },
    { label: "bare silent reply token", input: "NO_REPLY" },
    { label: "formatted silent reply token", input: "**NO_REPLY**" },
    { label: "fenced silent reply token", input: "```\nNO_REPLY\n```" },
    { label: "list-nested fenced silent reply token", input: "- ```\n  NO_REPLY\n  ```" },
    { label: "empty code fence", input: "```\n```" },
    { label: "language-only empty code fence", input: "```json\n   \n```" },
    { label: "empty tilde fence", input: "~~~\n~~~" },
    { label: "empty list-nested code fence", input: "- ```json\n  ```" },
    { label: "empty ordered list-nested code fence", input: "1. ```json\n   ```" },
    { label: "empty blockquoted list-nested code fence", input: "> - ```json\n>   ```" },
    { label: "empty header-only markdown table", input: "|   |\n| --- |" },
    { label: "empty multi-row markdown table", input: "| | |\n| --- | --- |\n| | |" },
    { label: "empty list-nested markdown table", input: "- |   |\n  | --- |" },
    { label: "heartbeat-only markdown table", input: "| HEARTBEAT_OK |\n| --- |" },
    { label: "silent-reply markdown table", input: "| NO_REPLY |\n| --- |" },
    { label: "empty task list item", input: "- [ ]" },
    { label: "task-list heartbeat token", input: "- [ ] HEARTBEAT_OK" },
    { label: "empty markdown image", input: "![]()" },
    { label: "whitespace-only markdown image destination", input: "![](   )" },
    { label: "unsafe javascript markdown image", input: "![](javascript:alert(1))" },
    { label: "empty base64 markdown image", input: "![](data:image/png;base64,)" },
    { label: "heartbeat prefix before empty markdown image", input: "HEARTBEAT_OK\n\n![]()" },
    { label: "heartbeat followed by silent reply token", input: "HEARTBEAT_OK\nNO_REPLY" },
    { label: "silent reply token followed by heartbeat", input: "NO_REPLY\nHEARTBEAT_OK" },
    {
      label: "heartbeat wrapping silent reply token",
      input: "HEARTBEAT_OK\nNO_REPLY\nHEARTBEAT_OK",
    },
    { label: "inline heartbeat and silent reply token", input: "HEARTBEAT_OK NO_REPLY" },
    {
      label: "silent reply tokens wrapping heartbeat",
      input: "NO_REPLY\nHEARTBEAT_OK\nNO_REPLY",
    },
    {
      label: "formatted heartbeat and silent reply tokens",
      input: "**HEARTBEAT_OK**\n**NO_REPLY**",
    },
    {
      label: "markdown table of heartbeat and silent reply tokens",
      input: "| HEARTBEAT_OK |\n| --- |\n| NO_REPLY |",
    },
    {
      label: "fenced heartbeat and silent reply tokens",
      input: "```\nHEARTBEAT_OK\nNO_REPLY\n```",
    },
    {
      label: "heartbeat and silent reply tokens before empty image",
      input: "HEARTBEAT_OK\nNO_REPLY\n\n![]()",
    },
  ])("suppresses silent or empty text for $label", ({ input }) => {
    expect(normalizeCronCompletionText(input)).toBeUndefined();
  });
});
