/**
 * @param {Iterable<readonly string[] | undefined>} scopes
 * @returns {readonly string[] | undefined}
 */
export function intersectProfileScopes(scopes) {
  /** @type {readonly string[] | undefined} */
  let intersection;
  for (const scope of scopes) {
    if (scope !== undefined) {
      intersection = intersection?.filter((value) => scope.includes(value)) ?? scope;
    }
  }
  return intersection;
}
