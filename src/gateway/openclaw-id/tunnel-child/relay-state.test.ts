import { describe, expect, it } from "vitest";
import { nextRelayState } from "./relay-state.js";

const URL = "https://relay.example.test/";
const initial = { online: false, denied: null, error: null };

describe("tunnel child relay state", () => {
  it("reports a relay-side denial and keeps it while iroh retries", () => {
    const denied = nextRelayState(initial, [
      { url: URL, connected: false, authDeniedReason: "not authorized" },
    ]);
    expect(denied).toEqual({ online: false, denied: "not authorized", error: null, url: URL });
    expect(nextRelayState(denied, [{ url: URL, connected: false }])).toEqual(denied);
  });

  it("clears the previous home's denial when another relay is connecting", () => {
    const denied = nextRelayState(initial, [
      { url: URL, connected: false, authDeniedReason: "not authorized" },
    ]);
    const url = "https://relay2.example.test/";
    expect(nextRelayState(denied, [{ url, connected: false }])).toEqual({
      online: false,
      denied: null,
      error: null,
      url,
    });
  });

  it("clears the denial once the relay admits the endpoint", () => {
    const denied = { online: false, denied: "not authorized", error: null };
    expect(nextRelayState(denied, [{ url: URL, connected: true }])).toEqual({
      online: true,
      denied: null,
      error: null,
      url: URL,
    });
  });

  it("reports connecting, not denied, for other failures", () => {
    expect(
      nextRelayState(initial, [{ url: URL, connected: false, lastError: "connection refused" }]),
    ).toMatchObject({ ...initial, url: URL, error: expect.stringContaining("reachable") });
  });
});

it("reports a new home while connecting, without waiting for admission", () => {
  const first = nextRelayState(initial, [{ url: URL, connected: true }]);
  const url = "https://relay2.example.test/";
  const next = nextRelayState(first, [{ url, connected: false }]);
  expect(next).toEqual({ online: false, denied: null, error: null, url });
  expect(nextRelayState(next, [])).toEqual(next);
});

// The native watcher supplies the stable classification only for newer relays.
it("retains the protocol diagnostic during retry and clears it on recovery", () => {
  const failed = nextRelayState(initial, [
    { url: URL, connected: false, protocolIncompatible: true },
  ]);
  expect(failed).toMatchObject({
    online: false,
    denied: null,
    error: expect.stringContaining("relay_urls"),
  });
  expect(nextRelayState(failed, [{ url: URL, connected: false }])).toEqual(failed);
  expect(nextRelayState(failed, [{ url: URL, connected: true }])).toMatchObject({
    online: true,
    error: null,
  });
  expect(
    nextRelayState(failed, [{ url: "https://other.example.test/", connected: false }]).error,
  ).toBeNull();
});
