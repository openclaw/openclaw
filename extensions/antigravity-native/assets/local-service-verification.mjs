import { createHash, randomBytes } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { lstat, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";

const accountsOrigin = "https://accounts.google.com";

// The action stays in the local owner; only a single Google Accounts link is admitted.
export function verificationAction(parts) {
  const candidates = new Set();
  for (const part of parts) {
    if (typeof part !== "string") {
      continue;
    }
    for (const match of part.matchAll(/\bhttps?:\/\/[^\s<>"'\x60]+/giu)) {
      const candidate = match[0].replace(/[),.\]]+$/u, "");
      if (candidate.length > 8192) {
        return undefined;
      }
      candidates.add(candidate);
      if (candidates.size > 1) {
        return undefined;
      }
    }
  }
  const [candidate] = candidates;
  const url = candidate && URL.parse(candidate);
  if (!url || url.origin !== accountsOrigin || url.username || url.password || url.hash) {
    return undefined;
  }
  return url.href;
}

const installRoot = "/usr/local/lib/openclaw-antigravity";
const guardFolder = installRoot + "/chrome-extensions";
const chromeGuard = "/opt/google/chrome/extensions/guard.crx";

async function readRootFile(path, maxBytes) {
  const file = await lstat(path);
  if (!file.isFile() || file.uid !== 0 || file.mode & 0o022 || file.size > maxBytes) {
    throw new Error("Untrusted Antigravity browser guard file.");
  }
  return readFile(path);
}

/** The administrator owns the signing pin and service-local external registration. */
export async function loadBrowserGuard() {
  const folder = await lstat(guardFolder);
  if (!folder.isDirectory() || folder.uid !== 0 || folder.mode & 0o022) {
    throw new Error("Untrusted Antigravity browser guard directory.");
  }
  const pin = JSON.parse(await readRootFile(installRoot + "/verification-guard.json", 4096));
  if (
    typeof pin?.id !== "string" ||
    typeof pin.sha256 !== "string" ||
    !/^[a-p]{32}$/u.test(pin.id) ||
    !/^[0-9a-f]{64}$/u.test(pin.sha256)
  ) {
    throw new Error("Invalid Antigravity browser guard pin.");
  }
  const names = await readdir(guardFolder);
  if (names.length !== 2 || !names.includes("guard.crx") || !names.includes(pin.id + ".json")) {
    throw new Error("Unexpected browser guard registration.");
  }
  const registration = JSON.parse(await readRootFile(guardFolder + "/" + pin.id + ".json", 4096));
  if (registration?.external_crx !== chromeGuard || registration.external_version !== "1.0.0") {
    throw new Error("Invalid Antigravity browser guard registration.");
  }
  const crx = await readRootFile(guardFolder + "/guard.crx", 1024 * 1024);
  if (createHash("sha256").update(crx).digest("hex") !== pin.sha256) {
    throw new Error("Antigravity browser guard did not match its pin.");
  }
  return pin.id;
}

/** The private browser owns one loopback port. There is never more than one live grant. */
export async function openBrowserGuardChannel({ id, signal }) {
  signal.throwIfAborted();
  if (typeof id !== "string" || !/^[a-p]{32}$/u.test(id)) {
    throw new Error("Invalid private browser guard identity.");
  }
  let authority;
  let live;
  let closed = false;
  const server = createServer(
    { maxHeaderSize: 4096, requestTimeout: 5000 },
    (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Connection", "close");
      const grant = live;
      if (
        !grant ||
        grant.signal.aborted ||
        signal.aborted ||
        request.method !== "GET" ||
        request.headers.host !== authority
      ) {
        response.writeHead(404).end();
        return;
      }
      if (!grant.bootIssued && request.url === grant.bootPath) {
        grant.bootIssued = true;
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.end(
          '<!doctype html><meta charset="utf-8"><script>location.replace(' +
            JSON.stringify(grant.extensionUrl) +
            ")</script>",
        );
      } else if (
        grant.bootIssued &&
        !grant.actionIssued &&
        request.url === "/handoff/" + grant.ticket
      ) {
        grant.actionIssued = true;
        response.setHeader("Content-Type", "application/json");
        response.once("finish", () => grant.receipt.resolve(true));
        response.end(
          JSON.stringify(grant.action === undefined ? { ready: true } : { url: grant.action }),
        );
        grant.action = undefined;
      } else {
        response.writeHead(404).end();
      }
    },
  );
  server.maxConnections = 8;
  const dispose = () => {
    if (closed) {
      return;
    }
    closed = true;
    abort[Symbol.dispose]();
    live?.dispose();
    server.close();
    server.closeAllConnections();
  };
  const abort = addAbortListener(signal, dispose);
  try {
    const listening = once(server, "listening", { signal });
    server.listen(0, "127.0.0.1");
    await listening;
    const { port } = server.address();
    authority = "127.0.0.1:" + port;
    return {
      dispose,
      handoff(action, phaseSignal) {
        phaseSignal.throwIfAborted();
        if (closed || live || (action !== undefined && verificationAction([action]) !== action)) {
          throw new Error("Invalid or busy private browser handoff.");
        }
        const bootPath = "/open/" + randomBytes(24).toString("hex");
        const ticket = randomBytes(24).toString("hex");
        const receipt = Promise.withResolvers();
        const extensionUrl =
          "chrome-extension://" +
          id +
          "/bridge.html#" +
          (action === undefined ? "ready/" : "") +
          port +
          "/" +
          ticket;
        const grant = {
          bootPath,
          ticket,
          action,
          receipt,
          extensionUrl,
          signal: phaseSignal,
          bootIssued: false,
          actionIssued: false,
          dispose: () => {
            if (live !== grant) {
              return;
            }
            live = undefined;
            grant.action = undefined;
            cancelled[Symbol.dispose]();
            receipt.resolve(false);
          },
        };
        live = grant;
        const cancelled = addAbortListener(phaseSignal, grant.dispose);
        return {
          entry: "http://" + authority + bootPath,
          received: receipt.promise,
          dispose: grant.dispose,
        };
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
