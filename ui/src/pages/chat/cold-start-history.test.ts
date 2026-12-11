import { describe, expect, it, vi } from "vitest";
import { readColdStartHistory } from "./cold-start-history.ts";

const key = "agent:main:work";

function fixture(replyKey = key) {
  const messages = [{ role: "user", content: "saved transcript" }];
  const client = {
    hello: {} as NonNullable<Parameters<typeof readColdStartHistory>[0]["hello"]>,
    request: vi.fn(async <T>() => ({ sessionKey: key, sessionInfo: { key: replyKey }, messages }) as T),
    addEventListener: vi.fn(),
  };
  return { client, messages };
}

describe("conditional cold startup history", () => {
  it("returns a matching authenticated snapshot only once", async () => {
    const { client, messages } = fixture();
    const take = readColdStartHistory(client, key)!;
    expect(await take(key, () => true)).toEqual(messages);
    expect(await take(key, () => true)).toBeUndefined();
    expect(client.request).toHaveBeenCalledExactlyOnceWith(
      "chat.startup",
      expect.objectContaining({ sessionKey: key }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(client.addEventListener).not.toHaveBeenCalled();
  });

  it("drops and aborts a mismatched selection without acquiring a listener", async () => {
    const { client } = fixture();
    const take = readColdStartHistory(client, key)!;
    expect(await take("agent:main:other", () => true)).toBeUndefined();
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.addEventListener).not.toHaveBeenCalled();
  });

  it("rejects a reply resolved by the server to a different canonical key", async () => {
    const { client } = fixture("agent:main:other");
    expect(await readColdStartHistory(client, key)!(key, () => true)).toBeUndefined();
  });

  it("does nothing without a canonical hint or authenticated hello", () => {
    const { client } = fixture();
    expect(readColdStartHistory(client, undefined)).toBeUndefined();
    expect(readColdStartHistory(client, "main")).toBeUndefined();
    expect(readColdStartHistory({ ...client, hello: null }, key)).toBeUndefined();
    expect(client.request).not.toHaveBeenCalled();
  });
});
