export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { statusCode: status, code, details });
  }
}
export const fail = (status, code, message, details) => { throw new AppError(status, code, message, details); };
export const envelope = (code, message, details) => ({ error: { code, message, ...(details ? { details } : {}) } });
