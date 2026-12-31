/** @param {{ state: number, agent: number }} announced */
export function writtenSchemas(announced) {
  return announced.state === 43 ? { ...announced, state: 42 } : announced;
}
