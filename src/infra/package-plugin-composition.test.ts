import { expect, it } from "vitest";
import { composePackagePlugins } from "./package-plugin-composition.js";

it("checks the OpenClaw host peer against its release compatibility version", () => {
  const host = { name: "openclaw", version: "2026.10.35" };
  const plugin = { id: "matrix", packageJson: { name: "@openclaw/matrix", version: "2026.10.35" } };
  const withHostPeer = (range: string) => [
    {
      ...plugin,
      packageJson: { ...plugin.packageJson, peerDependencies: { openclaw: range } },
    },
  ];
  expect(composePackagePlugins(host, withHostPeer(">=2026.11.4"))).toMatchObject(host);
  expect(() => composePackagePlugins(host, withHostPeer(">=2026.11.5"))).toThrow(
    "Selected plugin matrix requires peer openclaw@>=2026.11.5 in the distribution",
  );
});
