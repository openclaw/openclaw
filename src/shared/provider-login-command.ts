export function formatProviderLoginCommand(providerRef: string | null | undefined): string {
  return !providerRef || /^(?:refresh|access|cancel|choice)$/iu.test(providerRef)
    ? "/login"
    : `/login ${providerRef}`;
}
