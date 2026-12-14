export function suppressDeprecations(): void {
  try {
    process.noDeprecation = true;
  } catch {}
  process.env.NODE_NO_WARNINGS = "1";
}
