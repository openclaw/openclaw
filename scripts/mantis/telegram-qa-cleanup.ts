export async function removeTelegramQaNetwork(
  podman: (args: string[]) => Promise<string>,
  createdNetwork: string | undefined,
) {
  if (createdNetwork !== undefined) {
    await podman(["network", "rm", createdNetwork]);
  }
}
