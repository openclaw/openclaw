import { spawnSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32")(
  "passes only the broker inputs and public trust to Pond",
  () => {
    const dir = dirs.make("qa-pond-");
    const ca = join(dir, "ca.pem");
    const [certificate] = rootCertificates;
    if (!certificate) {
      throw new Error("Missing test CA certificate");
    }
    writeFileSync(ca, certificate + "\nprivate-file-trailer\n");
    writeFileSync(
      join(dir, "crabbox"),
      '#!/bin/sh\nprintf "%s\\n" "$CRABBOX_ENV_ALLOW" "$@"\ncat\n',
      {
        mode: 0o700,
      },
    );
    const proxy = new URL("http://127.0.0.1:3128");
    proxy.username = "openclaw";
    proxy.password = randomUUID();
    const run = (credential: string) =>
      spawnSync("bash", ["scripts/qa/pond-convex.sh", "test-lease", "slack", "--doctor"], {
        env: {
          PATH: dir + ":" + process.env.PATH,
          HTTPS_PROXY: proxy.href,
          NODE_EXTRA_CA_CERTS: ca,
          OPENCLAW_QA_CONVEX_SITE_URL: "https://example.convex.site",
          OPENCLAW_QA_CONVEX_SECRET_CI: credential,
        },
        encoding: "utf8",
      });
    const protectedRun = run("oc-sent-v2.fixture.end");
    expect(protectedRun.status).toBe(0);
    expect(protectedRun.stdout.split("\n")[0]).toBe(
      "OPENCLAW_QA_CONVEX_SITE_URL,OPENCLAW_QA_CONVEX_SECRET_CI",
    );
    expect(new X509Certificate(protectedRun.stdout).raw).toEqual(
      new X509Certificate(certificate).raw,
    );
    expect(protectedRun.stdout + protectedRun.stderr).not.toContain(proxy.password);
    expect(protectedRun.stdout).not.toMatch(/private-file-trailer|oc-sent-v2/);
    const plaintext = run("raw-fixture");
    expect(plaintext.status).toBe(2);
    expect(plaintext.stdout).toBe("");
    expect(plaintext.stderr).not.toContain("raw-fixture");
  },
);
