import fs from "node:fs/promises";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { processHoldsLoopbackPort } from "./restart-port-ownership.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("processHoldsLoopbackPort", () => {
  it.each([
    { endianness: "LE", host: "127.0.0.1", address: "0100007F" },
    { endianness: "BE", host: "127.0.0.1", address: "7F000001" },
    { endianness: "LE", host: "0.0.0.0", address: "00000000" },
    { endianness: "BE", host: "0.0.0.0", address: "00000000" },
  ] as const)(
    "finds a listener on $host on a $endianness host",
    async ({ endianness, address }) => {
      mockProcessPlatform("linux");
      vi.spyOn(os, "endianness").mockReturnValue(endianness);
      vi.spyOn(fs, "readFile").mockResolvedValue(
        `   0: ${address}:4965 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1`,
      );
      const descriptors: { readdir: (path: string) => Promise<string[]> } = fs;
      vi.spyOn(descriptors, "readdir").mockResolvedValue(["7"]);
      vi.spyOn(fs, "readlink").mockResolvedValue("socket:[4242]");

      await expect(processHoldsLoopbackPort(123, 18789)).resolves.toBe(true);
    },
  );
});
