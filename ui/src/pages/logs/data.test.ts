// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseLogLine } from "./log-lines.ts";

describe("parseLogLine", () => {
  it.each([
    {
      name: "uses the complete persisted message for subsystem records",
      record: {
        "0": '{"subsystem":"gateway"}',
        "1": "request failed",
        "2": "retry later",
        message: "request failed retry later",
        time: "2026-08-01T15:00:00.000Z",
        _meta: { logLevelName: "ERROR" },
      },
      message: "request failed retry later",
      subsystem: "gateway",
      level: "error",
      time: "2026-08-01T15:00:00.000Z",
    },
    {
      name: "joins every numeric segment for positional-only legacy records",
      record: {
        "0": '{"subsystem":"gateway"}',
        "1": "legacy request failed",
      },
      message: '{"subsystem":"gateway"} legacy request failed',
      subsystem: "gateway",
      level: null,
      time: null,
    },
    {
      name: "uses the plugin name from metadata when subsystem and module are absent",
      record: {
        message: "Plugin sync complete",
        time: "2026-10-25T12:00:00.000Z",
        _meta: { name: '{"plugin":"calendar-sync"}', logLevelName: "INFO" },
      },
      message: "Plugin sync complete",
      subsystem: "calendar-sync",
      level: "info",
      time: "2026-10-25T12:00:00.000Z",
    },
    {
      name: "uses the plugin name from positional metadata when subsystem and module are absent",
      record: {
        "0": '{"plugin":"billing-helper"}',
        "1": "Invoice cache warmed",
      },
      message: '{"plugin":"billing-helper"} Invoice cache warmed',
      subsystem: "billing-helper",
      level: null,
      time: null,
    },
    {
      name: "keeps module precedence over plugin",
      record: {
        message: "Queue drained",
        time: "2026-10-25T12:00:02.000Z",
        _meta: { name: '{"module":"queue-worker","plugin":"calendar-sync"}', logLevelName: "INFO" },
      },
      message: "Queue drained",
      subsystem: "queue-worker",
      level: "info",
      time: "2026-10-25T12:00:02.000Z",
    },
    {
      name: "keeps subsystem precedence over module and plugin",
      record: {
        message: "Channel ready",
        time: "2026-10-25T12:00:03.000Z",
        _meta: {
          name: '{"subsystem":"gateway/channels","module":"queue-worker","plugin":"calendar-sync"}',
          logLevelName: "INFO",
        },
      },
      message: "Channel ready",
      subsystem: "gateway/channels",
      level: "info",
      time: "2026-10-25T12:00:03.000Z",
    },
    {
      name: "keeps an empty subsystem instead of falling back to plugin",
      record: {
        message: "Empty subsystem kept blank",
        time: "2026-10-25T12:00:04.000Z",
        _meta: { name: '{"subsystem":"","plugin":"calendar-sync"}', logLevelName: "INFO" },
      },
      message: "Empty subsystem kept blank",
      subsystem: null,
      level: "info",
      time: "2026-10-25T12:00:04.000Z",
    },
  ])("$name", ({ record, message, subsystem, level, time }) => {
    const parsed = parseLogLine(JSON.stringify(record));

    expect(parsed.message).toBe(message);
    expect(parsed.subsystem).toBe(subsystem);
    expect(parsed.level).toBe(level);
    expect(parsed.time).toBe(time);
  });

  it("strips ANSI escape sequences from rendered log fields", () => {
    const parsed = parseLogLine(
      JSON.stringify({
        message: "\u001b[31mfailed\u001b[39m to start",
        _meta: { name: '{"subsystem":"gateway"}', logLevelName: "error" },
      }),
    );

    expect(parsed.subsystem).toBe("gateway");
    expect(parsed.message).toBe("failed to start");
    expect(parsed.raw).toContain("\\u001b");

    const pluginParsed = parseLogLine(
      JSON.stringify({
        message: "ANSI label cleaned",
        _meta: { name: '{"plugin":"\\u001b[31mmail-digest\\u001b[39m"}', logLevelName: "warn" },
      }),
    );

    expect(pluginParsed.subsystem).toBe("mail-digest");
  });

  it("strips OSC hyperlink escape payloads from displayed log fields", () => {
    const link = "\u001b]8;;https://example.test\u0007docs\u001b]8;;\u0007";

    expect(parseLogLine(`${link} ready`).message).toBe("docs ready");
  });
});
