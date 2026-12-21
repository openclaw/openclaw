import { type App, secrets } from "e2e";
import type { MobileChat } from "./chat.ts";
import { chat, pairing } from "./selectors.ts";

export const bundleId = {
  ios: "ai.openclawfoundation.app.debug",
  android: "ai.openclaw.app.debug",
};
const openChat = ["--openclaw-initial-tab", "chat", "--openclaw-initial-destination", "chat"];
const firstLaunch = [
  "--openclaw-reset-onboarding",
  ...openChat,
  "-AppleLanguages",
  "(en)",
  "-AppleLocale",
  "en_US",
];
const PAIRING_TIMEOUT_MS = 60_000;
const ANDROID_SETUP_PAGES = 4;

export async function pairWithGateway({
  app,
  device,
  platform,
  screen,
}: MobileChat & { app: App }) {
  const ios = platform === "ios";
  const bundle = ios ? bundleId.ios : bundleId.android;
  await device.installApp(undefined, { reinstall: await device.isAppInstalled(bundle) });
  const next = screen.getByText(pairing.next, { exact: true });

  if (ios) {
    await device.openApp(bundle, { relaunch: true, launchArguments: firstLaunch });
    await next.tap();
    const manual = screen.getByText(pairing.manual);
    const permission = screen.getByText(pairing.localNetwork);
    await permission.or(manual).first().waitFor();
    if (await permission.isVisible()) {
      await screen.getByText(pairing.allow, { exact: true }).tap();
    }
    await manual.tap();
    await screen.getByRole("textbox", pairing.code).fill(secrets.get("setup"));
    await screen.getByText(pairing.apply).tap();
    await screen.getByTestId(pairing.connect).tap();
    await screen.getByTestId(pairing.composer).waitFor({ timeout: PAIRING_TIMEOUT_MS });
    return;
  }

  await app.open();
  await next.tap();
  await screen.getByText(pairing.scan).tap();
  await screen.getByText(pairing.code).tap();
  await screen.getByRole("textbox").fill(secrets.get("setup"));
  await device.dismissKeyboard();
  await screen.getByText(pairing.useCode).tap();
  await screen.getByText(pairing.confirm).waitFor();
  await screen.getByText(pairing.accept, { exact: true }).tap();
  await screen
    .getByText(pairing.paired, { visible: true })
    .first()
    .waitFor({ timeout: PAIRING_TIMEOUT_MS });
  await next.tap();

  const menu = screen.getByLabel(chat.sidebar);
  const approve = screen.getByText(pairing.approve);
  for (let page = 0; page < ANDROID_SETUP_PAGES; page++) {
    await menu.or(approve).or(next).first().waitFor();
    if (await menu.isVisible()) {
      break;
    }
    await ((await approve.isVisible()) ? approve : next).tap();
  }
  await menu.tap();
  await screen.getByText(chat.overview, { exact: true }).tap();
  await screen.getByText(chat.online, { exact: true, visible: true }).first().waitFor();
  await menu.tap();
  await screen.getByText(chat.home, { exact: true }).tap();
}

export async function restartPairedChat({ device, platform, screen }: MobileChat) {
  if (platform === "ios") {
    await device.openApp(bundleId.ios, { relaunch: true, launchArguments: openChat });
    return;
  }
  await device.openApp(bundleId.android, { relaunch: true });
  await screen.getByLabel(chat.sidebar).tap();
  await screen.getByText(chat.home, { exact: true }).tap();
}
