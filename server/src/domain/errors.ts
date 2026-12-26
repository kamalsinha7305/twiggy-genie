/** An expected, explainable failure. `next_step` tells an agent what to do about it. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
  toJSON() {
    return { code: this.code, message: this.message, ...this.details };
  }
}
