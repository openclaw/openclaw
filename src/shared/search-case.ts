export function foldSearchCase(value: string): string {
  return value.toLowerCase().replace(/ς/g, "σ");
}
