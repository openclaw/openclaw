import { randomBytes } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { openBrowserGuardChannel } from "./local-service-verification.mjs";

function authority(family, host, display, cookie) {
  const u16 = (value) => {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16BE(value);
    return buffer;
  };
  return Buffer.concat([
    u16(family),
    ...[Buffer.from(host), Buffer.from(display), Buffer.from("MIT-MAGIC-COOKIE-1"), cookie].flatMap(
      (field) => [u16(field.length), field],
    ),
  ]);
}

// These are administrator-installed platform packages, never PATH- or request-selected.
const xvnc = "/usr/bin/Xvnc";
const chrome = "/usr/bin/google-chrome";

export async function openPrivateBrowser(ownedChild, run, parentSignal, guardId) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([parentSignal, lifetime.signal]);
  const startup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const children = [];
  const supervise = (executable, args, env, stdio) => {
    const child = ownedChild(executable, args, { cwd: run.cwd, env, stdio }, signal);
    children.push(child);
    void child.exited.then(() => lifetime.abort());
    return child;
  };
  let channel;
  const dispose = async () => {
    lifetime.abort();
    channel?.dispose();
    await Promise.all(children.map((child) => child.dispose()));
  };
  const browserHome = join(run.attempt, "browser");
  const rfb = join(run.attempt, "rfb");
  const serverAuthority = join(run.attempt, "Xserver.auth");
  const clientAuthority = join(run.attempt, "Xclient.auth");
  const profile = join(browserHome, "chrome");
  const opener = join(run.attempt, "xdg-open");
  const cookie = randomBytes(16);
  try {
    await mkdir(browserHome, { mode: 0o700 });
    await writeFile(serverAuthority, authority(65_535, "", "", cookie), {
      mode: 0o600,
      flag: "wx",
    });
    const server = supervise(
      xvnc,
      [
        "-displayfd",
        "3",
        "-auth",
        serverAuthority,
        "-nolisten",
        "tcp",
        "-geometry",
        "1280x800",
        "-rfbunixpath",
        rfb,
        "-rfbunixmode",
        "0600",
        "-rfbport",
        "-1",
        "-SecurityTypes",
        "None",
        "-AcceptCutText=0",
        "-SendCutText=0",
        "-SetPrimary=0",
        "-SendPrimary=0",
        "-noclipboard",
      ],
      { ...run.env, HOME: browserHome },
      ["ignore", "ignore", "ignore", "pipe"],
    );
    await server.spawned;
    // X signals listener readiness through displayfd. No fixed display number or
    // ambient X session is used. Time out before presenting a nonfunctional viewer.
    let display = "";
    const displayPipe = server.child.stdio[3];
    const onTimeout = () => displayPipe.destroy();
    startup.addEventListener("abort", onTimeout, { once: true });
    try {
      startup.throwIfAborted();
      for await (const bytes of displayPipe) {
        display += bytes.toString("ascii");
        if (display.length > 8) {
          throw new Error("X display number too long");
        }
        if (display.includes("\n")) {
          break;
        }
      }
    } finally {
      startup.removeEventListener("abort", onTimeout);
    }
    if (!/^\d{1,5}\n$/u.test(display) || !(await lstat(rfb)).isSocket()) {
      throw new Error("private display unavailable");
    }
    const number = display.trim();
    const host = hostname();
    await writeFile(clientAuthority, authority(256, host, number, cookie), {
      mode: 0o600,
      flag: "wx",
    });
    const displayEnv = {
      DISPLAY: ":" + number,
      XAUTHORITY: clientAuthority,
      XAUTHLOCALHOSTNAME: host,
    };
    const chromeEnv = {
      ...run.env,
      ...displayEnv,
      HOME: browserHome,
      XDG_RUNTIME_DIR: browserHome,
    };
    const chromeFlags = [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-breakpad",
      "--disable-setuid-sandbox", // Unit requires the unprivileged namespace sandbox.
      "--no-proxy-server",
      "--host-resolver-rules=MAP localhost 127.0.0.1",
      "--ozone-platform=x11",
      "--window-size=1280,800",
      "--window-position=0,0",
      "--user-data-dir=" + profile,
    ];
    const quote = (text) => "'" + text.replaceAll("'", "'\"'\"'") + "'";
    // Stock agy calls the system browser opener. The script passes the value directly to
    // the already running Chrome profile; neither the service nor Gateway reads the URL.
    // Only the browser sees the OAuth redirect and accesses agy's unchanged loopback.
    await writeFile(
      opener,
      [
        "#!/bin/sh",
        'test "$#" -eq 1 || exit 1',
        'case "$1" in',
        "https://accounts.google.com/o/oauth2/auth\\?*) ;;",
        "*) exit 1 ;;",
        "esac",
        "export HOME=" + quote(browserHome) + " XDG_RUNTIME_DIR=" + quote(browserHome),
        "exec " + [chrome, ...chromeFlags].map(quote).join(" ") + ' -- "$1" >/dev/null 2>&1',
        "",
      ].join("\n"),
      { mode: 0o700, flag: "wx" },
    );
    const chromeProcess = supervise(chrome, [...chromeFlags, "about:blank"], chromeEnv, [
      "ignore",
      "ignore",
      "ignore",
    ]);
    await chromeProcess.spawned;
    // Chrome creates this endpoint only for its own disposable browser profile. There is
    // no debug port, CDP, general launcher, shared profile, or --no-sandbox fallback.
    for (;;) {
      startup.throwIfAborted();
      try {
        if (
          (await lstat(join(profile, "SingletonSocket"))).isSymbolicLink() &&
          (await lstat(join(profile, "Default", "Extensions", guardId))).isDirectory()
        ) {
          break;
        }
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw error;
        }
      }
      await sleep(50, undefined, { signal: startup });
    }
    channel = await openBrowserGuardChannel({ id: guardId, signal });
    const handoff = async (action, parent) => {
      const bounded = AbortSignal.any([signal, parent, AbortSignal.timeout(15_000)]);
      const grant = channel.handoff(action, bounded);
      const entry = join(run.attempt, "guard-open-" + randomBytes(12).toString("hex") + ".html");
      // Only the one-shot starter goes in a protected file. The Google action
      // never appears on the command line or in a browser profile we copy.
      try {
        await writeFile(
          entry,
          '<!doctype html><meta charset="utf-8"><script>location.replace(' +
            JSON.stringify(grant.entry) +
            ")</script>",
          { mode: 0o600, flag: "wx" },
        );
        // Chrome routes this invocation to its existing, private profile owner.
        const open = ownedChild(
          chrome,
          [...chromeFlags, "--", pathToFileURL(entry).href],
          {
            cwd: run.cwd,
            env: chromeEnv,
            stdio: ["ignore", "ignore", "ignore"],
          },
          bounded,
        );
        try {
          await open.spawned;
          if (!(await open.exited) || !(await grant.received)) {
            throw new Error("The signed Antigravity browser guard did not accept the handoff.");
          }
          bounded.throwIfAborted();
        } finally {
          await open.dispose();
        }
      } finally {
        grant.dispose();
        await rm(entry, { force: true });
      }
    };
    // Missing, disabled, or incorrectly installed guards fail before stock OAuth.
    await handoff(undefined, signal);
    return {
      openVerification: (action, parent) => handoff(action, parent),
      path: rfb,
      signal,
      dispose,
      nativeEnv: { ...displayEnv, PATH: run.attempt + ":/usr/bin:/bin", BROWSER: opener },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
