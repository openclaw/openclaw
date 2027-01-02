import { expect, it } from "vitest";
import { decodeWindowsOutputBuffer } from "../infra/windows-encoding.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  appendCapturedOutput,
  createCapturedOutputBuffers,
  finalizeCapturedOutput,
  trackUtf8Output,
} from "./exec-output.js";

const gbkDirectory = Buffer.from([0xc4, 0xbf, 0xc2, 0xbc, 0xb2, 0xe2]);

it.each([
  ["UTF-8 cut at the start", Buffer.from("é café"), "tail", 7, "cp437", " café"],
  ["UTF-8 cut at the end", Buffer.from("café é"), "head", 7, "cp437", "café "],
  ["UTF-8 cut after plain ASCII", Buffer.from("cafe é"), "head", 6, "cp437", "cafe "],
  ["CP437 cut before an accent", Buffer.from("x\x82lan", "latin1"), "tail", 4, "cp437", "élan"],
  [
    "GBK cut after characters that resemble UTF-8",
    Buffer.concat([gbkDirectory, Buffer.from("\n")]),
    "head",
    6,
    "gbk",
    "目录测",
  ],
  [
    "CP866 that ends like unfinished UTF-8",
    Buffer.from([0x20, 0xe0, 0xa0]),
    "head",
    2,
    "cp866",
    " р",
  ],
] as const)(
  "keeps Windows output readable: %s",
  (_name, output, mode, limit, encoding, expected) => {
    withMockedPlatform("win32", () => {
      const capture = createCapturedOutputBuffers();
      for (const byte of output) {
        const chunk = Buffer.from([byte]);
        trackUtf8Output(capture, chunk);
        appendCapturedOutput(capture, chunk, limit, mode);
      }
      const buffer = finalizeCapturedOutput(capture, mode);
      expect(decodeWindowsOutputBuffer({ buffer, windowsEncoding: encoding })).toBe(expected);
    });
  },
);
