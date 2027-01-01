import { hasEmbedderTransport } from "../../app/remote-ingress.ts";

export function isLoaderUncarriedFrame(src: string | undefined, sandbox: string | undefined) {
  if (!src || sandbox === undefined || !hasEmbedderTransport()) {
    return false;
  }
  const url = URL.parse(src, window.location.href);
  return (
    url?.origin === window.location.origin && !sandbox.split(/\s+/u).includes("allow-same-origin")
  );
}
