/** Classification belongs to the contract boundary, not error text or tool names.
 * This is diagnostic metadata only, never an effect receipt or retry permission.
 */
export type ToolContractFailureCode = "input_contract" | "output_contract" | "invalid_contract";
type ToolContractFailure = {
  code: ToolContractFailureCode;
  input?: {
    validationReason: "missing_field" | "unexpected_field" | "invalid_value";
    schemaField: string;
  };
};
const failures = new WeakMap<Error, ToolContractFailure>();

export function markToolContractFailure<T extends Error>(
  error: T,
  code: ToolContractFailureCode,
  input?: ToolContractFailure["input"],
): T {
  failures.set(error, { code, input });
  return error;
}

export function getToolContractFailureCode(error: unknown): ToolContractFailureCode | undefined {
  return getToolContractFailure(error)?.code;
}

export function getToolContractFailure(error: unknown): ToolContractFailure | undefined {
  return error instanceof Error ? failures.get(error) : undefined;
}
