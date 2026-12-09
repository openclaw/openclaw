import fs from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { watchSwiftTestStall } from "../../scripts/lib/macos-swift-stall.mts";
import { withTempDir } from "../../src/test-utils/temp-dir.js";

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile,
}));

test("a late Swift profile has native frames on disk before symbolication", async () => {
  vi.stubEnv("MACOS_SWIFT_JOB_DEADLINE", String(Date.now() / 1000 + 4));
  await withTempDir("swift-stall-", async (dir) => {
    const stream = path.join(dir, "events.jsonl");
    fs.writeFileSync(
      stream,
      '{"kind":"test","payload":{"kind":"function","id":"slow"}}\n' +
        '{"kind":"event","payload":{"kind":"testStarted","testID":"slow"}}\n',
    );
    const frame = "1 ??? (StallTests + 256) [0x1000100]";
    let atSymbolication: string | undefined;
    execFile.mockImplementation((bin, args, _options, done) => {
      if (bin === "/bin/ps") {
        done(null, `42 ${process.pid} S 0.0 swiftpm-testing-helper`, "");
      } else if (bin === "/usr/bin/sample") {
        const file = path.join(dir, "openclaw-native-test-logs", `stall-${path.basename(dir)}.log`);
        atSymbolication = fs.readFileSync(file, "utf8");
        done(null, "", "");
      } else {
        done(null, args.includes("-noSymbolicate") ? frame : "", "");
      }
    });
    await watchSwiftTestStall(stream, dir)();
    expect(atSymbolication).toContain(frame);
  });
});
