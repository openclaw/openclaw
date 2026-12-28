import { generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../test/helpers/temp-dir.js";
import * as sshClient from "../infra/ssh-client.js";
import * as tmpDir from "../infra/tmp-openclaw-dir.js";
import { runSshMachineCommand } from "./bash-tools.exec-ssh.js";
import type { ExecMachine } from "./ssh-machine-credentials.js";

const tempDirs: string[] = [];
const password = `pw-${randomBytes(12).toString("hex")} "$x\\`;
const passphrase = `pp-${randomBytes(12).toString("hex")}`;
const pem = (cipher?: string) =>
  generateKeyPairSync("ed25519").privateKey.export({
    type: "pkcs8",
    format: "pem",
    ...(cipher ? { cipher, passphrase } : {}),
  }) as string;
const identityData = pem();
const encryptedIdentity = pem("aes-256-cbc");

const FAKE_SSH = `#!/bin/sh
dir=\${2%/*}
echo "argv=$*"
sed 's/^/config:/' "$2"
echo "force=$SSH_ASKPASS_REQUIRE"
env | grep -c LAB_KEY_PHRASE
ls -l "$dir" | sed 's/^/ls:/'
test -n "$SSH_ASKPASS" || exit 0
for prompt in "dev@lab's password: " "(dev@lab) Password: " "Enter passphrase for key '$dir/identity': " "Enter new UNIX password: " "(dev@lab) One-time password: " "dev@lab's old password: " "(dev@lab) Password for dev: " "Password: then code: " "Password for dev, then code: " "Verification code: "; do
  echo "answer[$prompt]=$("$SSH_ASKPASS" "$prompt")"
done
`;

async function run(
  credentials: Partial<ExecMachine["settings"]>,
  script = FAKE_SSH,
  options: { timeoutMs?: number; signal?: AbortSignal; assertCurrent?: () => void } = {},
) {
  const root = makeTempDir(tempDirs, "ssh-machine-");
  const scratch = path.join(root, "scratch");
  const command = path.join(root, "ssh");
  await fs.mkdir(scratch);
  await fs.writeFile(command, script, { mode: 0o700 });
  vi.spyOn(sshClient, "resolveSshClient").mockReturnValue(command);
  vi.spyOn(tmpDir, "resolvePreferredOpenClawTmpDir").mockReturnValue(scratch);
  const settled = await runSshMachineCommand({
    machine: { name: "Lab", settings: { host: "lab", user: "dev", port: 22, ...credentials } },
    argv: ["true"],
    timeoutMs: options.timeoutMs ?? 10_000,
    signal: options.signal,
    assertCurrent: options.assertCurrent,
  }).then(
    (result) => ({ result, error: "" }),
    (error: unknown) => ({ result: undefined, error: String(error) }),
  );
  expect(await fs.readdir(scratch)).toEqual([]);
  return { ...settled, output: settled.result?.stdout ?? "" };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe.runIf(process.platform !== "win32")("SSH machine sign-in", () => {
  it("leaves machines without credentials on the service account's SSH setup", async () => {
    const { output } = await run({});
    expect(output).toContain("config:  BatchMode yes");
    expect(output).toContain("config:  StrictHostKeyChecking yes");
    expect(output).toContain("force=\n");
    expect(output).not.toMatch(
      /Identit|PreferredAuthentications|PubkeyAuthentication|NumberOfPasswordPrompts/,
    );
  });

  it("answers only password prompts and keeps the password out of argv and config", async () => {
    const { output } = await run({ password });
    expect(output).toContain("config:BatchMode no");
    expect(output).toContain("config:  StrictHostKeyChecking yes");
    expect(output).toContain("config:PubkeyAuthentication no");
    expect(output).toContain("config:PreferredAuthentications password,keyboard-interactive");
    expect(output).toContain("force=force");
    expect(output).toContain(`answer[dev@lab's password: ]=${password}\n`);
    expect(output).toContain(`answer[(dev@lab) Password: ]=${password}\n`);
    expect(output).toMatch(/answer\[Enter passphrase [^\]]*\]=\n/);
    expect(output).toContain(`answer[(dev@lab) Password for dev: ]=${password}\n`);
    expect(output).toContain("answer[Enter new UNIX password: ]=\n");
    expect(output).toContain("answer[(dev@lab) One-time password: ]=\n");
    expect(output).toContain("answer[Password: then code: ]=\n");
    expect(output).toContain("answer[Password for dev, then code: ]=\n");
    expect(output).toContain("answer[dev@lab's old password: ]=\n");
    expect(output).toContain("answer[Verification code: ]=\n");
    expect(output).toMatch(/ls:-rw------- .* password/);
    expect(output).toMatch(/ls:-rwx------ .* askpass/);
    const beforeAnswers = output.slice(0, output.indexOf("answer["));
    expect(beforeAnswers).not.toContain(password);
  });

  it("offers a key without enabling prompts", async () => {
    const { output } = await run({ identityData });
    expect(output).toContain("config:BatchMode yes");
    expect(output).toMatch(/config: {2}IdentityFile .*\/identity/);
    expect(output).toContain("config:  IdentitiesOnly yes");
    expect(output).toContain("config:IdentityAgent none");
    expect(output).toContain("config:PreferredAuthentications publickey\n");
    expect(output).toMatch(/ls:-rw------- .* identity/);
  });

  it("combines an encrypted key with a password", async () => {
    const { output } = await run({
      identityData: encryptedIdentity,
      identityPassphrase: passphrase,
      password: `${password}\n`,
    });
    expect(output).toContain("config:PreferredAuthentications publickey,password\n");
    expect(output).toContain("config:KbdInteractiveAuthentication no");
    expect(output).toMatch(new RegExp(`answer\\[Enter passphrase [^\\]]*\\]=${passphrase}\\n`));
    expect(output).toContain(`answer[dev@lab's password: ]=${password}\n`);
  });

  it.each([
    ["object ref", { password: { source: "env", provider: "default", id: "MISSING" } }],
    ["env reference", { password: "${MISSING}" }],
    ["empty value", { password: "", identityData }],
  ] satisfies [string, Partial<ExecMachine["settings"]>][])(
    "stops before connecting when the password is an unresolved %s",
    async (_, credentials) => {
      const { error } = await run(credentials);
      expect(error).toContain('SSH machine "Lab" can’t sign in');
      expect(error).toContain("gateway.nodes.ssh.Lab.password is unavailable");
    },
  );

  it.each([
    ["encrypted key", { identityData: encryptedIdentity }, "private key is encrypted"],
    ["encrypted key with a BOM", { identityData: `\uFEFF${encryptedIdentity}` }, "is encrypted"],
    ["passphrase alone", { identityPassphrase: passphrase }, "without a private key"],
    ["multiline password", { password: `${password}\nsecond` }, "must be one line"],
  ])("explains an unusable %s without repeating it", async (_, credentials, message) => {
    const { error } = await run(credentials);
    expect(error).toContain(message);
    for (const value of Object.values(credentials)) {
      expect(error).not.toContain(value);
    }
  });

  it("reports a rejected login only when the client log rules out a session", async () => {
    const denied = "dev@lab: Permission denied (publickey,password).";
    const reply = (target: string, ...lines: string[]) =>
      `#!/bin/sh\necho "Authorized use only" >&2\nprintf '%s\\n' ${lines
        .map((line) => `"${line}"`)
        .join(" ")} >>${target}\nexit 255\n`;
    expect((await run({ password }, reply('"$4"', denied))).error).toContain(
      "rejected the saved password or key. The command did not run.",
    );
    for (const script of [
      reply("/dev/stderr", denied),
      reply('"$4"', "Authenticated to lab ([192.0.2.1]:22).", denied),
      reply('"$4"', denied, "Connection closed by remote host"),
    ]) {
      expect((await run({ password }, script)).result).toMatchObject({ exitCode: null });
    }
    expect((await run({}, reply("/dev/stderr", denied))).result).toMatchObject({ exitCode: null });
  });

  it("says when the sign-in helper cannot run", async () => {
    const log = "ssh_askpass: exec(/tmp/x/askpass): Permission denied";
    const script = `#!/bin/sh\nprintf '%s\\n' "${log}" "dev@lab: Permission denied (password)." >>"$4"\nexit 255\n`;
    expect((await run({ password }, script)).error).toContain("must allow programs to run");
  });

  it("says when the saved key cannot be read", async () => {
    const script = `#!/bin/sh\nprintf '%s\\n' 'Load key "/tmp/x/identity": error in libcrypto' "dev@lab: Permission denied (publickey)." >>"$4"\nexit 255\n`;
    expect((await run({ identityData: "not a key" }, script)).error).toContain("could not be read");
  });

  it("does not pass an environment-backed secret on to the SSH client", async () => {
    vi.stubEnv("LC_LAB_KEY_PHRASE", passphrase);
    const { output } = await run({
      identityData: encryptedIdentity,
      identityPassphrase: passphrase,
    });
    expect(output).toContain("force=force\n0\n");
  });

  it("keeps credentials out of ordinary SSH environment variables", async () => {
    vi.stubEnv("LOGNAME", password);
    vi.stubEnv("USER", passphrase);
    vi.stubEnv("USERPROFILE", encryptedIdentity);
    const { output } = await run(
      { password, identityData: encryptedIdentity, identityPassphrase: passphrase },
      '#!/bin/sh\nif [ -z "$LOGNAME$USER$USERPROFILE" ]; then echo clean; fi\n',
    );
    expect(output.trim()).toBe("clean");
  });

  it.each([{}, { password: "test-value" }])(
    "stops verification if the writer loses access during setup",
    async (credentials) => {
      const { error } = await run(credentials, "#!/bin/sh\nexit 0\n", {
        assertCurrent: () => {
          throw new Error("writer access revoked");
        },
      });
      expect(error).toContain("writer access revoked");
    },
  );

  it("removes sign-in files after a rejected login, timeout and cancellation", async () => {
    expect((await run({ password }, "#!/bin/sh\nexit 255\n")).result).toMatchObject({
      success: false,
      exitCode: null,
    });
    const hang = "#!/bin/sh\nexec sleep 30\n";
    expect((await run({ password }, hang, { timeoutMs: 100 })).result).toMatchObject({
      timedOut: true,
    });
    const signal = AbortSignal.timeout(100);
    expect((await run({ password }, hang, { signal })).error).toContain("Abort");
  });
});
