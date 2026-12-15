import { expect, it } from "vitest";
import { resolveLoopbackHealthUrl } from "./provider-local-service-health.js";
it("pins a native HTTP health alias to the matching child listener only", async () => {
  const url = "http://inference.internal:19432/health?ready=1";
  const local = async () => [{ address: "::1" }, { address: "127.0.0.1" }];
  expect(await resolveLoopbackHealthUrl(url, ["127.0.0.1"], local)).toBe(
    "http://127.0.0.1:19432/health?ready=1",
  );
  expect(await resolveLoopbackHealthUrl(url, ["::1"], local)).toBe(
    "http://[::1]:19432/health?ready=1",
  );
  expect(await resolveLoopbackHealthUrl(url, ["127.0.0.2"], local)).toBe(url);
  expect(
    await resolveLoopbackHealthUrl(url, ["127.0.0.1"], async () => [
      ...(await local()),
      { address: "192.0.2.1" },
    ]),
  ).toBe(url);
  const tls = url.replace("http:", "https:");
  expect(await resolveLoopbackHealthUrl(tls, ["127.0.0.1"], local)).toBe(tls);
});
