export class ImageOptimizationLimitError extends Error {
  constructor(
    message: string,
    readonly maxBytes: number,
  ) {
    super(message);
    this.name = "ImageOptimizationLimitError";
  }
}
