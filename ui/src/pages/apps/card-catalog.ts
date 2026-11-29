// Keep searchable card identities independent of the lazy page’s art and actions.
const appCard = (id: string, key = id) => ({
  id,
  anchor: `app-${id}`,
  copyKey: `appsPage.cards.${key}`,
});

export const APP_CARDS = {
  ios: appCard("ios"),
  android: appCard("android"),
  appleWatch: appCard("apple-watch", "appleWatch"),
  wearOs: appCard("wear-os", "wearOs"),
  macos: appCard("macos"),
  windows: appCard("windows"),
  linux: appCard("linux"),
  chrome: appCard("chrome-extension", "chrome"),
  plugins: appCard("plugins"),
};
