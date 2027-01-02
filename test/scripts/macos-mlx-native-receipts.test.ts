import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  configBlob,
  configUrl,
  type Facts,
} from "../../scripts/lib/macos-mlx-native/artifacts.mts";
import { foundationRecord, sandboxDenials } from "../../scripts/lib/macos-mlx-native/receipts.mts";

describe("bounded unified-log evidence", () => {
  const done = JSON.stringify({ finished: 1 }) + "\n";
  function event(resource: string, operation = "file-write-create", pid = 99, stamp = 1001) {
    const timestamp = new Date(stamp * 1000).toISOString();
    return (
      JSON.stringify({
        timestamp,
        eventMessage: `Sandbox: probe(${pid}) deny(1) ${operation} ${resource}`,
      }) + "\n"
    );
  }
  const parse = (raw: string) =>
    sandboxDenials(Buffer.from(raw), 99, 1000, 1003, {
      "probe-tmp": "/run/tmp",
      "probe-hf-cache": "/run/hub",
      owned: "/run",
    });

  it("requires an exact child, time interval and completion record", () => {
    const log =
      event("/run/local") +
      event("com.apple.foreign", "mach-lookup", 98) +
      event("com.apple.old", "mach-lookup", 99, 999) +
      event("com.apple.trustd", "mach-lookup");
    expect(parse(log + done)).toEqual([
      {
        pid: 99,
        operation: "file-write-create",
        pathRelation: "owned",
        resourceState: "available",
      },
      {
        pid: 99,
        operation: "mach-lookup",
        systemService: "com.apple.trustd",
        resourceState: "available",
      },
    ]);
    expect(() => parse(log)).toThrow("lacks completion");
    expect(() => parse(done + log)).toThrow("after denial completion");
    expect(() => parse(event("/run/x").repeat(17) + done)).toThrow("overflow");
    expect(() => parse(event("a".repeat(65536)) + done)).toThrow("invalid denial capture");
    expect(() => parse(log.replace(".000Z", ".000") + done)).toThrow("timezone");
  });

  it("keeps staging, cache and Keychain categories distinct without retaining filenames", () => {
    const paths = [
      "/run/tmp/private-file",
      "/run/hub/private-file",
      "/private/var/folders/ab/opaque-runner/T/private-file",
      "/var/folders/ab/opaque-runner/C/private-file",
      "/Library/Keychains/System.keychain",
      "<private>",
      "/run/../private-file",
    ];
    const raw = paths
      .map((resource) => event(resource))
      .join("")
      .replaceAll("1970-01-01T00:16:41.000Z", "1970-01-01 00:16:41.000000+0000");
    const records = parse(raw + done);
    expect(records.map((record) => record.pathRelation)).toEqual([
      "probe-tmp",
      "probe-hf-cache",
      "darwin-user-temp",
      "darwin-user-cache",
      "system-keychain",
      undefined,
      "outside-known-roots",
    ]);
    expect(
      records.every(
        (item, index) => item.resourceState === (index < 5 ? "available" : "unavailable"),
      ),
    ).toBe(true);
    expect(JSON.stringify(records)).not.toMatch(
      /opaque-runner|private-file|System\.keychain|\/run/u,
    );
  });
});

const success = {
  pid: 99,
  mode: "download",
  ok: true,
  moved: true,
  platformTemporaryAgreement: true,
  status: 200,
  acceptedBytes: 680,
  gitBlob: configBlob,
  url: configUrl,
};
const preflight = {
  nativeLookup: "available",
  nativeURLMatches: true,
  foundationURLMatches: true,
  destinationParentURLMatches: true,
  nativePathMatches: true,
  foundationPathMatches: true,
  destinationParentPathMatches: true,
  nativeHasDirectoryPath: true,
  foundationHasDirectoryPath: true,
  platformHasDirectoryPath: true,
  destinationParentHasDirectoryPath: true,
  firstFailed: null,
};
const failure = {
  pid: 99,
  mode: "download",
  ok: false,
  moved: false,
  failure: "platform-temp-preflight",
};
const parse = (data: Facts) => foundationRecord(Buffer.from(JSON.stringify(data)), 99, "download");

it("checks the native receipt identity and complete download evidence", () => {
  expect(parse(success)).toEqual(success);
  for (const change of [
    { pid: 98 },
    { mode: "data" },
    { headers: "private" },
    { acceptedBytes: 681 },
    { moved: false },
    { platformTemporaryAgreement: false },
    { url: configUrl + "?private=true" },
    { gitBlob: "a".repeat(40) },
    { errors: [{ domain: "oops", code: 2, text: "private" }] },
  ]) {
    expect(() => parse({ ...success, ...change })).toThrow();
  }
  expect(() => parse({ ...success, headers: "x".repeat(4096) })).toThrow("receipt size");
});

it.each([
  ...["query-invalid", "copy-length-mismatch"].map((nativeLookup) => ({
    nativeLookup,
    nativeURLMatches: null,
    nativePathMatches: null,
    nativeHasDirectoryPath: null,
    firstFailed: "native-lookup",
  })),
  { nativeURLMatches: false, nativePathMatches: false, firstFailed: "native-url" },
  { foundationURLMatches: false, foundationPathMatches: false, firstFailed: "foundation-url" },
  {
    destinationParentURLMatches: false,
    destinationParentPathMatches: false,
    firstFailed: "destination-parent-url",
  },
  {
    destinationParentURLMatches: false,
    destinationParentHasDirectoryPath: false,
    firstFailed: "destination-parent-url",
  },
])("identifies the first failed Foundation comparison %o", (change) => {
  const value = { ...failure, preflight: { ...preflight, ...change } };
  expect(parse(value)).toEqual(value);
  expect(JSON.stringify(value.preflight)).not.toContain("/");
});

it("refuses inconsistent preflight results, missing guards and raw fields", () => {
  const facts = {
    ...preflight,
    nativeURLMatches: false,
    nativeHasDirectoryPath: false,
    firstFailed: "native-url",
  };
  const patches = [
    { path: "/private/example" },
    { nativeLookup: "unknown" },
    { nativeURLMatches: "false" },
    { firstFailed: "foundation-url" },
    { nativeURLMatches: true, firstFailed: null },
    { nativeLookup: "query-invalid", firstFailed: "native-lookup" },
    { foundationPathMatches: false },
  ];
  for (const change of [
    { preflight: null },
    { preflight: {} },
    { ok: true },
    { moved: true },
    { platformTemporaryAgreement: true },
    ...patches.map((patch) => ({ preflight: { ...facts, ...patch } })),
  ]) {
    expect(() => parse({ ...failure, preflight: facts, ...change })).toThrow();
  }
});

describe("native Foundation download probe", () => {
  const source = fs.readFileSync(
    new URL("../../scripts/lib/macos-mlx-native/foundation-admission.swift", import.meta.url),
    "utf8",
  );
  const body = source.slice(
    source.indexOf("    func run(_ url: URL)"),
    source.indexOf("func emit("),
  );
  function before(input: string, first: string, last: string) {
    expect(input).toContain(first);
    expect(input.indexOf(last)).toBeGreaterThan(input.indexOf(first));
  }
  it("records the same temporary directory operands it tests before opening a session", () => {
    for (const expression of [
      "darwinTemporaryDirectory()",
      "FileManager.default.temporaryDirectory",
      "destination.deletingLastPathComponent()",
    ]) {
      expect(body.split(expression)).toHaveLength(2);
    }
    before(body, 'result["preflight"]', "guard let nativeTemporary = nativeResolved");
    before(
      body,
      'result["failure"] = "platform-temp-preflight"',
      "URLSession(configuration: .default)",
    );
    before(
      body,
      'result["platformTemporaryAgreement"] = true',
      "URLSession(configuration: .default)",
    );
    for (const name of ["nativeTemporary", "foundationResolved", "destinationParent"]) {
      expect(body).toContain(name + " == platformTemporary");
    }
  });
  it("keeps the default session and caps both native transfer paths before accepting bytes", () => {
    expect(source).toContain("URLSession(configuration: original.configuration, delegate: self");
    expect(source).toContain("session.downloadTask(with: url)");
    expect(source).toContain("didFinishDownloadingTo location: URL");
    before(source, "temporary == self.platformTemporary", "moveItem(at: location");
    before(source, "data.count <= 680 - self.bytes.count", "self.bytes.append(data)");
    expect(source).toContain("totalBytesWritten <= 680");
    expect(source).toContain("callback-move-or-read");
    expect(source).not.toMatch(
      /ephemeral|requestCachePolicy|httpCookieStorage|urlCredentialStorage|localizedDescription|allHeaderFields/u,
    );
  });
});
