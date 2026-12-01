// Scalar edit sessions keep their initial primitive branch while focused rerenders apply patches.
import {
  isSupportedConfigValueValid,
  normalizeNumericValue,
  numericInputConstraints,
} from "./config-form.constraints.ts";
import {
  coerceConfigFormNumberString,
  isConfigFormDecimalNumberString,
  isConfigFormUnsafeIntegerString,
} from "./config-form.numeric.ts";
import { schemaType, type JsonSchema } from "./config-form.shared.ts";

type ScalarControl = HTMLInputElement | HTMLTextAreaElement;
type ScalarValueBranch = "string" | "number" | "boolean";

export type ScalarEditHint = {
  branch?: ScalarValueBranch;
};

export type NumericDraftState = {
  raw: string;
  badInput: boolean;
};

export type NumericInputState = { parsed?: number; message: string };

type ScalarInputState = {
  edit?: ScalarEditHint;
  pathKey: string;
  presentationIdentity: string;
};

const scalarInputState = new WeakMap<ScalarControl, ScalarInputState>();

export function scalarValueBranch(value: unknown): ScalarValueBranch | undefined {
  const type = typeof value;
  return type === "string" || type === "number" || type === "boolean" ? type : undefined;
}

export function beginScalarEdit(
  target: ScalarControl,
  initialBranch: ScalarValueBranch | undefined,
): ScalarEditHint {
  const state = scalarInputState.get(target);
  if (!state) {
    return { branch: initialBranch };
  }
  state.edit ??= { branch: initialBranch };
  return state.edit;
}

export function scalarEditHintForInput(
  target: ScalarControl,
  initialBranch: ScalarValueBranch | undefined,
): ScalarEditHint {
  return scalarInputState.get(target)?.edit ?? { branch: initialBranch };
}

export function finishScalarEdit(target: ScalarControl): void {
  const state = scalarInputState.get(target);
  if (state) {
    state.edit = undefined;
  }
}

export function syncScalarEditIdentity(
  element: ScalarControl,
  pathKey: string,
  presentationIdentity: string,
): void {
  const previous = scalarInputState.get(element);
  const edit =
    element.ownerDocument.activeElement === element &&
    previous?.pathKey === pathKey &&
    previous.presentationIdentity === presentationIdentity
      ? previous.edit
      : undefined;
  scalarInputState.set(element, {
    edit,
    pathKey,
    presentationIdentity,
  });
}

export function coerceTextInputValue(
  value: string,
  schema: JsonSchema,
  editHint: ScalarEditHint,
): string | number | boolean | undefined {
  const trimmed = value.trim();
  const variants = schema.anyOf ?? schema.oneOf ?? [];
  const stringCandidateValid = isSupportedConfigValueValid(schema, value);
  const currentBranch = editHint.branch;
  const booleanCandidate = trimmed === "true" ? true : trimmed === "false" ? false : undefined;
  if (booleanCandidate !== undefined && isSupportedConfigValueValid(schema, booleanCandidate)) {
    let booleanBranchValid = false;
    let explicitBooleanBranchValid = false;
    for (const variant of variants) {
      const booleanBranch =
        schemaType(variant) === "boolean" ||
        typeof variant.const === "boolean" ||
        variant.enum?.some((entry) => typeof entry === "boolean");
      if (!booleanBranch || !isSupportedConfigValueValid(variant, booleanCandidate)) {
        continue;
      }
      booleanBranchValid = true;
      explicitBooleanBranchValid ||=
        Object.is(variant.const, booleanCandidate) ||
        Boolean(variant.enum?.some((entry) => Object.is(entry, booleanCandidate)));
    }
    if (
      booleanBranchValid &&
      (currentBranch !== "string" || explicitBooleanBranchValid || !stringCandidateValid)
    ) {
      return booleanCandidate;
    }
  }
  let numberCandidate: number | undefined;
  for (const variant of variants) {
    const type = schemaType(variant);
    if (type !== "number" && type !== "integer") {
      continue;
    }
    const candidate = coerceConfigFormNumberString(value, type === "integer");
    if (typeof candidate === "number" && isSupportedConfigValueValid(schema, candidate)) {
      numberCandidate = candidate;
      break;
    }
  }
  if (currentBranch === "number") {
    if (numberCandidate !== undefined) {
      return numberCandidate;
    }
    if (isConfigFormDecimalNumberString(value)) {
      return stringCandidateValid && isConfigFormUnsafeIntegerString(trimmed) ? value : undefined;
    }
  }
  if (currentBranch === "string" && stringCandidateValid) {
    return value;
  }
  return numberCandidate ?? value;
}

// Partial numeric text ("3.", "-", "1e") reports value === "" with
// validity.badInput set. Treating it as an intentional clear committed
// undefined mid-keystroke, wiping the stored value and the user's input.
export function resolveNumericInputState(
  target: HTMLInputElement,
  params: { schema: JsonSchema; isRequired?: boolean },
  invalidMessage: string,
): NumericInputState {
  const raw = target.value;
  if (raw.trim() === "") {
    return {
      message: target.validity.badInput || params.isRequired === true ? invalidMessage : "",
    };
  }
  const parsed = coerceConfigFormNumberString(raw, schemaType(params.schema) === "integer");
  return typeof parsed === "number"
    ? { parsed, message: isSupportedConfigValueValid(params.schema, parsed) ? "" : invalidMessage }
    : { message: invalidMessage };
}

export function resolveStepperBase(params: {
  activeDraft: NumericDraftState | null;
  effectiveValue: unknown;
  schema: JsonSchema;
}): number | undefined {
  if (params.activeDraft) {
    if (params.activeDraft.badInput) {
      return undefined;
    }
    if (params.activeDraft.raw.trim() === "") {
      return typeof params.schema.default === "number" && Number.isFinite(params.schema.default)
        ? params.schema.default
        : undefined;
    }
    const parsed = coerceConfigFormNumberString(
      params.activeDraft.raw,
      schemaType(params.schema) === "integer",
    );
    return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
  }
  return typeof params.effectiveValue === "number" && Number.isFinite(params.effectiveValue)
    ? params.effectiveValue
    : undefined;
}

export function resolveStepperCandidate(params: {
  base: number | undefined;
  direction: -1 | 1;
  numericStep: number;
  constraints: ReturnType<typeof numericInputConstraints> | undefined;
  schema: JsonSchema;
}): number | undefined {
  if (params.base === undefined) {
    return undefined;
  }
  const raw = params.base + params.direction * params.numericStep;
  if (params.constraints?.step === "any") {
    if (
      params.direction < 0 &&
      params.constraints.exclusiveMin !== undefined &&
      raw <= params.constraints.exclusiveMin
    ) {
      return undefined;
    }
    if (
      params.direction > 0 &&
      params.constraints.exclusiveMax !== undefined &&
      raw >= params.constraints.exclusiveMax
    ) {
      return undefined;
    }
  }
  const candidate = normalizeNumericValue(raw, params.schema);
  if (
    !Number.isFinite(candidate) ||
    (params.direction > 0 ? candidate <= params.base : candidate >= params.base) ||
    !isSupportedConfigValueValid(params.schema, candidate)
  ) {
    return undefined;
  }
  return candidate;
}

export function resolveStepperChars(
  activeDraft: NumericDraftState | null,
  renderedValue: string,
  placeholder: string | undefined,
): number {
  const sample = (activeDraft?.raw ?? renderedValue) || placeholder || "";
  return Math.max(5, sample.length);
}
