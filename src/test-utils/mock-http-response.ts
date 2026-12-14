import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { lowercasePreservingWhitespace } from "@openclaw/normalization-core/string-coerce";

export function createMockServerResponse(): ServerResponse & { body?: string } {
  const headers: Record<string, string> = {};
  const res: {
    req: IncomingMessage;
    headersSent: boolean;
    statusCode: number;
    body?: string;
    setHeader: (key: string, value: string) => unknown;
    getHeader: (key: string) => string | undefined;
    end: (body?: string) => unknown;
  } = {
    req: new IncomingMessage(new Socket()),
    headersSent: false,
    statusCode: 200,
    setHeader: (key: string, value: string) => {
      headers[lowercasePreservingWhitespace(key)] = value;
      return res;
    },
    getHeader: (key: string) => headers[lowercasePreservingWhitespace(key)],
    end: (body?: string) => {
      res.headersSent = true;
      res.body = body;
      return res;
    },
  };
  return res as unknown as ServerResponse & { body?: string };
}
