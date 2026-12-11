import { describe, expect, it, vi } from "vitest";
import {
  conversationDirectoryEntry,
  createDirectorySearch,
  directoryPickerKind,
  formatDirectoryEntry,
  type ConfigDirectoryEntry,
  type DirectorySearchState,
} from "./config-form.directory-picker.ts";

describe("directoryPickerKind", () => {
  const hints = {
    "channels.slack.channels": { directoryPicker: "group" as const },
    "channels.slack.allowFrom": { directoryPicker: "user" as const },
    "channels.slack.channels.*.users": { directoryPicker: "user" as const },
    "channels.slack.accounts.*.allowFrom": { directoryPicker: "user" as const },
  };

  it("resolves exact hint paths", () => {
    expect(directoryPickerKind(["channels", "slack", "channels"], hints)).toBe("group");
  });

  it("applies the collection hint to array items", () => {
    expect(directoryPickerKind(["channels", "slack", "allowFrom", 2], hints)).toBe("user");
  });

  it("matches wildcard segments for map entries", () => {
    expect(directoryPickerKind(["channels", "slack", "channels", "C0123", "users", 0], hints)).toBe(
      "user",
    );
    expect(
      directoryPickerKind(["channels", "slack", "accounts", "work", "allowFrom", 1], hints),
    ).toBe("user");
  });

  it("leaves unannotated paths without a picker", () => {
    expect(directoryPickerKind(["channels", "slack", "defaultTo"], hints)).toBeUndefined();
    expect(
      directoryPickerKind(["channels", "slack", "channels", "C0123", "enabled"], hints),
    ).toBeUndefined();
  });
});

describe("conversationDirectoryEntry", () => {
  const base = {
    conversationRef: "conv:slack:default:direct:U1",
    channel: "slack",
    accountId: "default",
    target: "user:U0123ABCD",
    firstSeenAt: 0,
    lastSeenAt: 0,
  };

  it("strips kind prefixes and maps direct conversations to users", () => {
    const entry = conversationDirectoryEntry({
      ...base,
      kind: "direct",
      label: "Jane Doe",
    });
    expect(entry).toEqual({ id: "U0123ABCD", kind: "user", label: "Jane Doe" });
  });

  it("maps channel conversations to groups and drops id-equal labels", () => {
    const entry = conversationDirectoryEntry({
      ...base,
      kind: "channel",
      target: "channel:C0123ABCD",
      label: "C0123ABCD",
    });
    expect(entry).toEqual({ id: "C0123ABCD", kind: "group" });
  });

  it("keeps bare ids untouched", () => {
    expect(conversationDirectoryEntry({ ...base, kind: "group", target: "C77" }).id).toBe("C77");
  });
});

describe("formatDirectoryEntry", () => {
  it("shows the display name with the stable id", () => {
    expect(formatDirectoryEntry({ id: "C01", kind: "group", label: "#general" })).toBe(
      "#general — C01",
    );
    expect(formatDirectoryEntry({ id: "U07", kind: "user" })).toBe("U07");
  });
});

describe("createDirectorySearch", () => {
  const entries: ConfigDirectoryEntry[] = [
    { id: "U1", kind: "user", label: "Ada" },
    { id: "C1", kind: "group", label: "#eng" },
  ];

  function collect() {
    const states: DirectorySearchState[] = [];
    return { states, onState: (state: DirectorySearchState) => states.push(state) };
  }

  it("debounces and reports only matching-kind entries", async () => {
    vi.useFakeTimers();
    try {
      const search = vi.fn().mockResolvedValue(entries);
      const sink = collect();
      const lookup = createDirectorySearch({
        directory: { search },
        kind: "user",
        onState: sink.onState,
      });
      lookup.query("a");
      lookup.query("ad");
      await vi.advanceTimersByTimeAsync(249);
      expect(search).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(search).toHaveBeenCalledTimes(1);
      expect(search).toHaveBeenCalledWith("user", "ad");
      await vi.runAllTimersAsync();
      expect(sink.states.at(-1)).toEqual({
        query: "ad",
        status: "ready",
        options: [{ id: "U1", kind: "user", label: "Ada" }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an error state without throwing", async () => {
    vi.useFakeTimers();
    try {
      const sink = collect();
      const lookup = createDirectorySearch({
        directory: { search: vi.fn().mockRejectedValue(new Error("missing_scope")) },
        kind: "group",
        onState: sink.onState,
      });
      lookup.query("eng");
      await vi.runAllTimersAsync();
      expect(sink.states.at(-1)).toEqual({ query: "eng", status: "error", options: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale completions after a newer query", async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst: (value: ConfigDirectoryEntry[]) => void = () => {};
      const search = vi
        .fn()
        .mockImplementationOnce(
          () => new Promise<ConfigDirectoryEntry[]>((resolve) => (resolveFirst = resolve)),
        )
        .mockResolvedValue([{ id: "U2", kind: "user" as const }]);
      const sink = collect();
      const lookup = createDirectorySearch({
        directory: { search },
        kind: "user",
        onState: sink.onState,
      });
      lookup.query("first");
      await vi.advanceTimersByTimeAsync(250);
      lookup.query("second");
      await vi.advanceTimersByTimeAsync(250);
      resolveFirst(entries);
      await vi.runAllTimersAsync();
      const ready = sink.states.filter((state) => state.status === "ready");
      expect(ready).toEqual([
        { query: "second", status: "ready", options: [{ id: "U2", kind: "user" }] },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears pending work and resets to idle on empty queries and stop", async () => {
    vi.useFakeTimers();
    try {
      const search = vi.fn().mockResolvedValue(entries);
      const sink = collect();
      const lookup = createDirectorySearch({
        directory: { search },
        kind: "user",
        onState: sink.onState,
      });
      lookup.query("ada");
      lookup.query("   ");
      await vi.runAllTimersAsync();
      expect(search).not.toHaveBeenCalled();
      expect(sink.states.at(-1)).toEqual({ query: "", status: "idle", options: [] });
      lookup.query("ada");
      lookup.stop();
      await vi.runAllTimersAsync();
      expect(search).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
