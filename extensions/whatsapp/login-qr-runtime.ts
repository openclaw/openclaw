type StartWebLoginWithQr = typeof import("./src/login-qr.js").startWebLoginWithQr;
type WaitForWebLogin = typeof import("./src/login-qr.js").waitForWebLogin;
type RecordQrLinkedOwner = typeof import("./src/login-qr.js").recordQrLinkedOwner;

export async function startWebLoginWithQr(
  ...args: Parameters<StartWebLoginWithQr>
): ReturnType<StartWebLoginWithQr> {
  const { startWebLoginWithQr: startWebLoginWithQrLocal } = await import("./src/login-qr.js");
  return await startWebLoginWithQrLocal(...args);
}

export async function waitForWebLogin(
  ...args: Parameters<WaitForWebLogin>
): ReturnType<WaitForWebLogin> {
  const { waitForWebLogin: waitForWebLoginLocal } = await import("./src/login-qr.js");
  return await waitForWebLoginLocal(...args);
}

export async function recordQrLinkedOwner(
  ...args: Parameters<RecordQrLinkedOwner>
): ReturnType<RecordQrLinkedOwner> {
  const { recordQrLinkedOwner: recordQrLinkedOwnerLocal } = await import("./src/login-qr.js");
  return await recordQrLinkedOwnerLocal(...args);
}
