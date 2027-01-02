import { expect } from "vitest";

export function expectRpcSuccess(response: unknown, payload: unknown) {
  expect(response).toMatchObject({ ok: true, payload });
}

export function expectRpcFailure(response: unknown, error: unknown) {
  expect(response).toMatchObject({ ok: false, error });
}
