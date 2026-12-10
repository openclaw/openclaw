// A failed stream preparation reaches the agent as message text, without Error metadata.
// Recognize only our complete cache diagnostic, never an arbitrary server response body.
export function isLlamaCppModelCacheError(errorMessage: string): boolean {
  return /^Model (?:is not cached|file is damaged or incomplete) at [^\r\n]+\. Run openclaw models auth login --provider llama-cpp --method (?:local to download and verify the model|local-media to download and verify the missing or invalid artifact)\.$/u.test(
    errorMessage,
  );
}

export class MissingLlamaServerLibraryError extends Error {
  override name = "MissingLlamaServerLibraryError";
}

export function formatLlamaServerRuntimeError(error: unknown): Error {
  const cause = error instanceof Error ? error : new Error(String(error));
  const library = cause.message.match(/error while loading shared libraries: ([\w.+-]+):/u)?.[1];
  if (!library) {
    return cause;
  }
  const runtime = /^lib(?:ssl|crypto)\.so\.3$/u.test(library)
    ? "OpenSSL 3 (libssl3t64 or libssl3 on Debian/Ubuntu)"
    : library.startsWith("libgomp.so.")
      ? "OpenMP (libgomp1 on Debian/Ubuntu or libgomp on Fedora)"
      : library;
  return new MissingLlamaServerLibraryError(
    `Missing llama-server shared library ${library}. Install the ${runtime} runtime using your system package manager, then rerun llama.cpp setup. Detail: ${cause.message}`,
    { cause },
  );
}
