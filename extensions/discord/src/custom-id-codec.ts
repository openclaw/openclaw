export const encodeCustomIdComponent: (value: string) => string = encodeURIComponent;

export function decodeCustomIdComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function escapeCustomIdFieldValue(value: string): string {
  return value.replace(/%/g, "%25").replace(/;/g, "%3B");
}

export function needsCustomIdFieldEscaping(value: string): boolean {
  return /[%;]/.test(value);
}

export function unescapeCustomIdFieldValue(value: string): string {
  return value.replace(/%(25|3B)/gi, (match) => (match.toLowerCase() === "%25" ? "%" : ";"));
}
