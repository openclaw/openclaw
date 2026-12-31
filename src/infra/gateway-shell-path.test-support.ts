import { beforeEach, vi } from "vitest";
import * as gatewayPath from "./gateway-shell-path.js";

export function usePreparedGatewayShellPath() {
  beforeEach(() => {
    const prepared = vi
      .spyOn(gatewayPath, "readGatewayShellPath")
      .mockImplementation(async () =>
        process.platform === "win32" ? undefined : process.env.PATH,
      );
    return () => prepared.mockRestore();
  });
}
