import net from "node:net";
import tls from "node:tls";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { withTimeout } from "openclaw/plugin-sdk/security-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findGraphemeChunkEnd } from "openclaw/plugin-sdk/text-grapheme";
import {
  parseIrcLine,
  parseIrcPrefix,
  sanitizeIrcOutboundText,
  sanitizeIrcTarget,
} from "./protocol.js";
import type { IrcNickServConfig } from "./types.js";

const IRC_ERROR_CODES = new Set(["432", "464", "465"]);
const IRC_NICK_COLLISION_CODES = new Set(["433", "436"]);
const IRC_MAX_LINE_BYTES = 512;
// Recipients see our line with the server's `:nick!user@host ` prefix in front, and 512 bytes
// bounds that relayed line too: servers truncate it or reject the send outright (Ergo answers
// 417 "Line too long to be relayed without truncation"). Our user@host is only as long as the
// server makes it, so reserve its ceiling: `~` + USERLEN 10, and HOSTLEN 63.
const IRC_MAX_RELAY_USER_BYTES = 11;
const IRC_MAX_RELAY_HOST_BYTES = 63;
// Inbound framing cap: IRCv3 allows up to 8191 bytes of message tags plus a 512-byte
// line body. Bound a pending (unterminated) line at twice that so compliant servers
// never trip it, while a peer that withholds the line terminator cannot grow memory.
const IRC_MAX_INBOUND_LINE_LENGTH = 16 * 1024;
// Silent network drops need a receive deadline even when TCP never reports a close.
const IRC_LIVENESS_TIMEOUT_MS = 4 * 60_000;

function takeIrcPrivmsgChunk(text: string, maxChars: number, maxBytes: number): string {
  let end = 0;
  let bytes = 0;
  for (const codePoint of text) {
    const codePointBytes = Buffer.byteLength(codePoint, "utf8");
    const exceedsCharCap = end > 0 && end + codePoint.length > maxChars;
    if (exceedsCharCap || bytes + codePointBytes > maxBytes) {
      break;
    }
    end += codePoint.length;
    bytes += codePointBytes;
  }
  if (end === 0) {
    throw new Error("IRC target leaves no room for message text within the 512-byte line limit");
  }
  if (end === text.length) {
    return text;
  }
  const splitAt = text.lastIndexOf(" ", end);
  const preferredEnd = splitAt >= Math.floor(end / 2) ? splitAt : end;
  return text.slice(0, findGraphemeChunkEnd(text, 0, end, preferredEnd));
}

export type IrcClientOptions = {
  host: string;
  port: number;
  tls: boolean;
  nick: string;
  username: string;
  realname: string;
  password?: string;
  nickserv?: IrcNickServOptions;
  channels?: string[];
  connectTimeoutMs?: number;
  messageChunkMaxChars?: number;
  abortSignal?: AbortSignal;
  onPrivmsg?: (event: {
    senderNick: string;
    connectedNick: string;
    rawLine: string;
  }) => void | Promise<void>;
  onNotice?: (text: string, target?: string) => void;
  onError?: (error: Error) => void;
  onDisconnect?: () => void;
};

type IrcNickServOptions = Omit<IrcNickServConfig, "passwordFile">;

export type IrcClient = Awaited<ReturnType<typeof connectIrcClient>>;

function toIrcError(err: unknown): Error {
  if (err instanceof Error) {
    return err;
  }
  return new Error(typeof err === "string" ? err : JSON.stringify(err));
}

let nickCollisionFallbackSeq = 0;

function buildFallbackNick(nick: string): string {
  const safe = nick.replace(/[^A-Za-z0-9_\-[\]\\`^{}|]/g, "");
  const base = safe || "openclaw";
  const seq = ++nickCollisionFallbackSeq;
  const suffix = seq === 1 ? "_" : `_${seq}`;
  const maxNickLen = 30;
  if (base.length + suffix.length > maxNickLen) {
    return `${base.slice(0, maxNickLen - suffix.length)}${suffix}`;
  }
  return `${base}${suffix}`;
}

function buildIrcNickServCommands(options?: IrcNickServOptions): string[] {
  if (!options || options.enabled === false) {
    return [];
  }
  const password = sanitizeIrcOutboundText(options.password ?? "");
  if (!password) {
    return [];
  }
  const service = sanitizeIrcTarget(options.service?.trim() || "NickServ");
  const commands = [`PRIVMSG ${service} :IDENTIFY ${password}`];
  if (options.register) {
    const registerEmail = sanitizeIrcOutboundText(options.registerEmail ?? "");
    if (!registerEmail) {
      throw new Error("IRC NickServ register requires registerEmail");
    }
    commands.push(`PRIVMSG ${service} :REGISTER ${password} ${registerEmail}`);
  }
  return commands;
}

export async function connectIrcClient(options: IrcClientOptions) {
  const timeoutMs = options.connectTimeoutMs ?? 15000;
  const messageChunkMaxChars = Math.max(1, Math.floor(options.messageChunkMaxChars ?? 350));

  if (!options.host.trim()) {
    throw new Error("IRC host is required");
  }
  if (!options.nick.trim()) {
    throw new Error("IRC nick is required");
  }

  const desiredNick = options.nick.trim();
  let currentNick = desiredNick;
  let ready = false;
  let closed = false;
  let nickServRecoverAttempted = false;
  let fallbackNickAttempted = false;
  let removeAbortListener: (() => void) | null = null;

  const socket = options.tls
    ? tls.connect({
        host: options.host,
        port: options.port,
        // SNI carries host names only; Bun refuses an IP address here.
        ...(net.isIP(options.host) ? {} : { servername: options.host }),
      })
    : net.connect({ host: options.host, port: options.port });

  socket.setEncoding("utf8");

  const readyDeferred = createDeferred<void>();

  const fail = (err: unknown) => {
    const error = toIrcError(err);
    options.onError?.(error);
    if (!ready) {
      readyDeferred.reject(error);
    }
  };

  const failAndClose = (err: unknown) => {
    fail(err);
    close();
  };

  const sendRaw = (line: string) => {
    const cleaned = line.replace(/[\r\n]+/g, "").trim();
    if (!cleaned) {
      throw new Error("IRC command cannot be empty");
    }
    socket.write(`${cleaned}\r\n`);
  };

  const tryRecoverNickCollision = (): boolean => {
    const nickServEnabled = options.nickserv?.enabled !== false;
    const nickservPassword = sanitizeIrcOutboundText(options.nickserv?.password ?? "");
    if (nickServEnabled && !nickServRecoverAttempted && nickservPassword) {
      nickServRecoverAttempted = true;
      try {
        const service = sanitizeIrcTarget(options.nickserv?.service?.trim() || "NickServ");
        sendRaw(`PRIVMSG ${service} :GHOST ${desiredNick} ${nickservPassword}`);
        sendRaw(`NICK ${desiredNick}`);
        return true;
      } catch (err) {
        fail(err);
      }
    }

    if (!fallbackNickAttempted) {
      fallbackNickAttempted = true;
      const fallbackNick = buildFallbackNick(desiredNick);
      if (
        normalizeLowercaseStringOrEmpty(fallbackNick) !==
        normalizeLowercaseStringOrEmpty(currentNick)
      ) {
        try {
          sendRaw(`NICK ${fallbackNick}`);
          currentNick = fallbackNick;
          return true;
        } catch (err) {
          fail(err);
        }
      }
    }
    return false;
  };

  const join = (channel: string) => {
    const target = sanitizeIrcTarget(channel);
    if (!target.startsWith("#") && !target.startsWith("&")) {
      throw new Error(`IRC JOIN target must be a channel: ${channel}`);
    }
    sendRaw(`JOIN ${target}`);
  };

  const sendPrivmsg = async (target: string, text: string, replyTo?: string) => {
    const effect = captureEffectAuthority();
    const normalizedTarget = sanitizeIrcTarget(target);
    const message = text.replace(/\r\n|[\r\t]/g, " ");
    const cleaned = sanitizeIrcOutboundText(message);
    if (!cleaned) {
      throw new Error("Message must be non-empty for IRC sends");
    }
    const relayPrefixBytes =
      Buffer.byteLength(`:${currentNick}!@ `, "utf8") +
      IRC_MAX_RELAY_USER_BYTES +
      IRC_MAX_RELAY_HOST_BYTES;
    const lineOverheadBytes =
      relayPrefixBytes + Buffer.byteLength(`PRIVMSG ${normalizedTarget} :\r\n`, "utf8");
    const maxChunkBytes = IRC_MAX_LINE_BYTES - lineOverheadBytes;
    let remaining = replyTo ? sanitizeIrcOutboundText(`${message}\n\n[reply:${replyTo}]`) : cleaned;
    const chunks: string[] = [];
    while (remaining.length > 0) {
      const chunk = takeIrcPrivmsgChunk(remaining, messageChunkMaxChars, maxChunkBytes).trim();
      chunks.push(chunk);
      remaining = remaining.slice(chunk.length).trimStart();
    }
    let sent = false;
    await effect
      .initiate(() => {
        for (const chunk of chunks) {
          options.abortSignal?.throwIfAborted();
          if (!ready || closed) {
            throw new Error("IRC connection closed before send");
          }
          sendRaw(`PRIVMSG ${normalizedTarget} :${chunk}`);
          sent = true;
        }
      })
      .catch((error: unknown) => {
        if (sent) {
          throw createChannelPartialDeliveryError(error, {
            messageIds: [],
            visibleReplySent: true,
          });
        }
        throw error;
      });
  };

  let lastReceivedAt = performance.now();
  const livenessTimer = setInterval(() => {
    if (!ready || closed) {
      return;
    }
    const silentMs = performance.now() - lastReceivedAt;
    if (silentMs >= IRC_LIVENESS_TIMEOUT_MS) {
      fail(new Error(`IRC server sent nothing for ${Math.round(silentMs / 1000)}s; reconnecting`));
      // Let the close listener notify the monitor, which owns reconnect and backoff.
      socket.destroy();
    } else if (silentMs >= IRC_LIVENESS_TIMEOUT_MS / 2) {
      sendRaw("PING :openclaw");
    }
  }, 30_000);
  livenessTimer.unref();

  const quit = (reason?: string) => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(livenessTimer);
    removeAbortListener?.();
    removeAbortListener = null;
    const safeReason = sanitizeIrcOutboundText(reason ?? "bye");
    try {
      if (safeReason) {
        sendRaw(`QUIT :${safeReason}`);
      } else {
        sendRaw("QUIT");
      }
    } catch {
      // Ignore quit failures while shutting down.
    }
    socket.end();
  };

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(livenessTimer);
    removeAbortListener?.();
    removeAbortListener = null;
    socket.destroy();
  };

  let buffer = "";
  let receiveOverflowed = false;
  const abortOversizedInput = () => {
    receiveOverflowed = true;
    buffer = "";
    fail(new Error(`IRC server sent a line longer than ${IRC_MAX_INBOUND_LINE_LENGTH} characters`));
    // Destroy directly: close() is a no-op after quit(), which only half-closes the socket.
    // When still open, the socket close listener reports the disconnect so callers can recover.
    socket.destroy();
  };
  socket.on("data", (chunk: string) => {
    if (receiveOverflowed) {
      return;
    }
    lastReceivedAt = performance.now();
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      if (idx > IRC_MAX_INBOUND_LINE_LENGTH) {
        abortOversizedInput();
        return;
      }
      const rawLine = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");

      if (!rawLine) {
        continue;
      }
      const line = parseIrcLine(rawLine);
      if (!line) {
        continue;
      }

      if (line.command === "PING") {
        const payload = line.trailing ?? line.params[0] ?? "";
        sendRaw(`PONG :${payload}`);
        continue;
      }

      if (line.command === "NICK") {
        const prefix = parseIrcPrefix(line.prefix);
        if (
          prefix.nick &&
          normalizeLowercaseStringOrEmpty(prefix.nick) ===
            normalizeLowercaseStringOrEmpty(currentNick)
        ) {
          currentNick = (line.trailing ?? line.params[0] ?? currentNick).trim();
        }
        continue;
      }

      const nickCollision = IRC_NICK_COLLISION_CODES.has(line.command);
      if (!ready && (nickCollision || IRC_ERROR_CODES.has(line.command))) {
        if (nickCollision && tryRecoverNickCollision()) {
          continue;
        }
        // NICKLEN may arrive only after registration. Shorten generated nicks on 432,
        // preserving the collision suffix and stopping before the base becomes empty.
        if (line.command === "432" && fallbackNickAttempted) {
          const suffixIndex = currentNick.lastIndexOf("_");
          if (suffixIndex > 1) {
            const shorterNick =
              currentNick.slice(0, suffixIndex - 1) + currentNick.slice(suffixIndex);
            try {
              sendRaw(`NICK ${shorterNick}`);
              currentNick = shorterNick;
              continue;
            } catch (err) {
              failAndClose(err);
              return;
            }
          }
        }
        const detail =
          line.trailing ??
          (line.params.join(" ") || (nickCollision ? "nickname in use" : "login rejected"));
        failAndClose(new Error(`IRC login failed (${line.command}): ${detail}`));
        return;
      }

      if (line.command === "001") {
        ready = true;
        const nickParam = line.params[0];
        if (nickParam && nickParam.trim()) {
          currentNick = nickParam.trim();
        }
        try {
          const nickServCommands = buildIrcNickServCommands(options.nickserv);
          for (const command of nickServCommands) {
            sendRaw(command);
          }
        } catch (err) {
          fail(err);
        }
        for (const channel of options.channels || []) {
          const trimmed = channel.trim();
          if (!trimmed) {
            continue;
          }
          try {
            join(trimmed);
          } catch (err) {
            fail(err);
          }
        }
        readyDeferred.resolve();
        continue;
      }

      if (line.command === "NOTICE") {
        options.onNotice?.(line.trailing ?? "", line.params[0]);
        continue;
      }

      if (line.command === "PRIVMSG") {
        const targetParam = line.params[0];
        const target = targetParam?.trim() ?? "";
        const text = line.trailing ?? line.params[1] ?? "";
        const prefix = parseIrcPrefix(line.prefix);
        const senderNick = prefix.nick?.trim() ?? "";
        const isCtcpQuery =
          text.startsWith("\u0001") && !text.toUpperCase().startsWith("\u0001ACTION ");
        if (!target || !senderNick || !text.trim() || isCtcpQuery) {
          continue;
        }
        if (options.onPrivmsg) {
          void Promise.resolve(
            options.onPrivmsg({
              senderNick,
              connectedNick: currentNick,
              rawLine,
            }),
          ).catch((error: unknown) => {
            fail(error);
          });
        }
      }
    }
    // Whatever remains has no line terminator yet; refuse to retain an unbounded partial line.
    if (buffer.length > IRC_MAX_INBOUND_LINE_LENGTH) {
      abortOversizedInput();
    }
  });

  socket.once("connect", () => {
    try {
      const password = options.password?.trim();
      if (password) {
        // Servers read only the first word of a middle parameter, so a passphrase
        // with spaces or a leading ":" must go in the trailing parameter.
        sendRaw(
          password.includes(" ") || password.startsWith(":")
            ? `PASS :${password}`
            : `PASS ${password}`,
        );
      }
      sendRaw(`NICK ${options.nick.trim()}`);
      sendRaw(`USER ${options.username.trim()} 0 * :${sanitizeIrcOutboundText(options.realname)}`);
    } catch (err) {
      failAndClose(err);
    }
  });

  socket.on("error", (err: unknown) => {
    fail(err);
    // Node reports a TLS record error without closing the socket, and its next error
    // would have no listener. Let the close listener notify the monitor.
    socket.destroy();
  });

  socket.once("close", () => {
    clearInterval(livenessTimer);
    if (!closed) {
      closed = true;
      removeAbortListener?.();
      removeAbortListener = null;
      if (!ready) {
        fail(new Error("IRC connection closed before ready"));
      } else {
        options.onDisconnect?.();
      }
    }
  });

  if (options.abortSignal) {
    const abort = () => {
      if (!ready) {
        failAndClose(new Error("IRC connect aborted"));
        return;
      }
      quit("shutdown");
    };
    if (options.abortSignal.aborted) {
      abort();
    } else {
      options.abortSignal.addEventListener("abort", abort, { once: true });
      removeAbortListener = () => options.abortSignal?.removeEventListener("abort", abort);
    }
  }

  try {
    await withTimeout(readyDeferred.promise, timeoutMs, "IRC connect");
  } catch (error) {
    close();
    throw error;
  }

  return {
    get nick() {
      return currentNick;
    },
    isReady: () => ready && !closed,
    join,
    sendPrivmsg,
    quit,
    close,
  };
}
