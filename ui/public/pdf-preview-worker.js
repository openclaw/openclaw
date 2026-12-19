let currentUrl;
self.addEventListener("message", ({ data }) => {
  if (data?.type === "dispose") {
    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
    }
    currentUrl = undefined;
    self.close();
    self.postMessage({ type: "disposed" }, []);
    return;
  }
  // An open tab can load this worker after the Gateway's assets have been updated.
  const blob = data?.blob;
  const bytes = data?.bytes;
  const size =
    blob === undefined && bytes instanceof ArrayBuffer
      ? bytes.byteLength
      : blob instanceof Blob && blob.type === "application/pdf"
        ? blob.size
        : 0;
  if (
    data?.type !== "show" ||
    !Number.isSafeInteger(data.generation) ||
    data.generation < 1 ||
    size === 0 ||
    size > 16 * 1024 * 1024
  ) {
    self.postMessage({ type: "error", generation: data?.generation }, []);
    return;
  }
  try {
    const next = URL.createObjectURL(blob ?? new Blob([bytes], { type: "application/pdf" }));
    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
    }
    currentUrl = next;
    self.postMessage({ type: "shown", generation: data.generation, url: next }, []);
  } catch {
    self.postMessage({ type: "error", generation: data.generation }, []);
  }
});
self.postMessage({ type: "ready", acceptsPdfBlob: true }, []);
