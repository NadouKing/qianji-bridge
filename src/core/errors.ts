/** 稳定业务错误，附带机器可读错误码。 */
export class AppError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}

/** 将任意异常归一化为安全的结构化错误对象（不回显凭据或堆栈）。 */
export function toErrorPayload(error: unknown): { code: string; message: string; details?: Record<string, unknown> } {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  const message = error instanceof Error ? error.message : "内部错误";
  return { code: "INTERNAL_ERROR", message };
}
