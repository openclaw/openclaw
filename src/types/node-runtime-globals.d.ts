type BodyInit = Exclude<RequestInit["body"], undefined>;
type FormDataEntryValue = string | import("node:buffer").File;
type HeadersInit = Exclude<RequestInit["headers"], undefined>;
type ReadableStreamReadResult<T> =
  | import("node:stream/web").ReadableStreamReadDoneResult<T>
  | import("node:stream/web").ReadableStreamReadValueResult<T>;
type RequestCredentials = Exclude<RequestInit["credentials"], undefined>;
type RequestInfo = Parameters<typeof fetch>[0];

declare namespace WebAssembly {
  type Module = object;

  function compile(bytes: ArrayBuffer | ArrayBufferView): Promise<Module>;
}

interface JSON {
  isRawJSON(value: unknown): boolean;
  rawJSON(text: string): { readonly rawJSON: string };
}
