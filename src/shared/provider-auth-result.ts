export class ProviderCredentialsSavedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderCredentialsSavedError";
  }
}

export class ProviderAuthConfigApplyError extends ProviderCredentialsSavedError {
  constructor(cause: unknown) {
    super(
      `Credentials saved, but provider settings could not be applied: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "ProviderAuthConfigApplyError";
  }
}
