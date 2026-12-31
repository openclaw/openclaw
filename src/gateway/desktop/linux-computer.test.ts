import { expect, it, vi } from "vitest";
import { linuxLoginCheck } from "./linux-computer.js";

const query = vi.hoisted(() => vi.fn());
vi.mock("../../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/exec.js")>()),
  runExec: query,
}));

it.skipIf(!process.getuid)(
  "checks the current login's own locker even when logind reports unlocked",
  async () => {
    const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
    const check = linuxLoginCheck({ XDG_SESSION_ID: "3", DISPLAY: ":0" });
    const signal = new AbortController().signal;
    try {
      for (const state of ["b false", "b true", "unknown"]) {
        const responses = [
          "User=1000\nClass=user\nSeat=seat0\nActive=yes\nRemote=no\nType=x11\nDisplay=:0\nDesktop=xfce\nLockedHint=no",
          JSON.stringify([{ name: "org.xfce.ScreenSaver", session: "3", connection: ":1.9" }]),
          state,
          "3",
        ];
        query.mockImplementation(async () => ({ stdout: responses.shift() }));
        if (state === "b false") {
          await check(signal);
        } else {
          await expect(check(signal)).rejects.toThrow(/Unlock|Cannot verify/u);
        }
      }
    } finally {
      uid.mockRestore();
    }
  },
);
