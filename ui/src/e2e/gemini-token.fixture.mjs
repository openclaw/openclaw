const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  if (
    url.hostname === "generativelanguage.googleapis.com" &&
    /auth[_]?tokens/i.test(url.pathname)
  ) {
    return Response.json({ name: "auth_tokens/synthetic-gemini-live" });
  }
  return originalFetch(input, init);
};
