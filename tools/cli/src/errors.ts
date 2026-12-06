export class AppError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'AppError';
    this.exitCode = exitCode;
  }
}
