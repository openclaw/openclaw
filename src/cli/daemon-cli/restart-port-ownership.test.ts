import { describe, expect, it } from "vitest";
import { loopbackListenHexAddresses } from "./restart-port-ownership.js";

describe("loopbackListenHexAddresses", () => {
  it("encodes 127.0.0.1 and 0.0.0.0 for little-endian hosts", () => {
    expect(loopbackListenHexAddresses("LE")).toEqual(["0100007F", "00000000"]);
  });

  it("encodes 127.0.0.1 and 0.0.0.0 for big-endian hosts such as s390x", () => {
    expect(loopbackListenHexAddresses("BE")).toEqual(["7F000001", "00000000"]);
  });
});
