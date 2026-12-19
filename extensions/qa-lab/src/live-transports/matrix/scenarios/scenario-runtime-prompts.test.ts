import { expect, it, vi } from "vitest";
import { buildMatrixQaToken } from "./scenario-runtime-prompts.js";

const randomInt = vi.hoisted(() => vi.fn<(min: number, max: number) => number>());
vi.mock("node:crypto", () => ({ randomInt }));

it.each([1_000_000_000, 9_999_999_999])("builds a ten-digit Matrix marker at %i", (value) => {
  randomInt.mockReturnValueOnce(value);
  const token = buildMatrixQaToken("MATRIX_QA_CANARY");
  expect(randomInt).toHaveBeenLastCalledWith(1_000_000_000, 10_000_000_000);
  expect(token).toBe(`MATRIX_QA_CANARY_${value}`);
  expect(token).toMatch(/^MATRIX_QA_CANARY_[1-9]\d{9}$/);
});
