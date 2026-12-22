/** Admission owns setup too, while run resources belong only to a registered fork. */
export async function withForkAdmission<T>(
  admission: { close: () => void },
  cleanup: () => void,
  run: (registered: () => void) => Promise<T>,
): Promise<T> {
  let registered = false;
  try {
    return await run(() => {
      registered = true;
    });
  } finally {
    admission.close();
    if (registered) {
      cleanup();
    }
  }
}
