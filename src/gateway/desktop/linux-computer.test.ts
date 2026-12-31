import { expect, it, vi } from "vitest";
import { isLocalX11Login, linuxLoginCheck } from "./linux-computer.js";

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
      const local =
        "User=1000\nClass=user\nSeat=seat0\nActive=yes\nRemote=no\nType=x11\nDisplay=:0\nDesktop=xfce\nLockedHint=no";
      const env = { XDG_SESSION_ID: "3", DISPLAY: ":0" };
      query.mockResolvedValueOnce({ stdout: local }).mockResolvedValueOnce({ stdout: "3" });
      expect(await isLocalX11Login({ ...env, DISPLAY: ":0.0" })).toBe(true);
      query.mockResolvedValueOnce({ stdout: local.replace("Remote=no", "Remote=yes") });
      expect(await isLocalX11Login(env)).toBe(false);
      query.mockResolvedValueOnce({ stdout: local });
      expect(await isLocalX11Login({ ...env, DISPLAY: ":10" })).toBe(false);
      query.mockResolvedValueOnce({ stdout: local.replace("xfce", "lxqt") });
      expect(await isLocalX11Login(env)).toBe(false);
      for (const state of ["b false", "b true", "unknown"]) {
        const responses = [
          local,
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
