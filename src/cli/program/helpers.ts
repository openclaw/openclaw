import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { InvalidArgumentError } from "commander";

export function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function parseStrictPositiveIntOption(value: string, flag: string): number {
  const parsed = parseStrictPositiveInteger(value);
  if (parsed === undefined) {
    throw new InvalidArgumentError(`${flag} must be a positive integer.`);
  }
  return parsed;
}
