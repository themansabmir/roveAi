export class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export class BadRequestError extends HttpError {
  constructor(message: string, details?: unknown) {
    super(400, "BAD_REQUEST", message, details);
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = "Unauthorized") {
    super(401, "UNAUTHORIZED", message);
  }
}

export class PaymentRequiredError extends HttpError {
  constructor(message = "Payment required: Insufficient Research Units", details?: unknown) {
    super(402, "PAYMENT_REQUIRED", message, details);
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = "Forbidden") {
    super(403, "FORBIDDEN", message);
  }
}

export class NotFoundError extends HttpError {
  constructor(message = "Resource not found") {
    super(404, "NOT_FOUND", message);
  }
}

export class ConflictError extends HttpError {
  constructor(message: string, details?: unknown) {
    super(409, "CONFLICT", message, details);
  }
}

export class PaymentRequiredError extends HttpError {
  constructor(
    message = "Payment required: Insufficient credits",
    details?: unknown
  ) {
    super(402, "PAYMENT_REQUIRED", message, details);
  }
}

export class QuotaExceededError extends HttpError {
  constructor(
    message = "Quota exceeded",
    details?: unknown
  ) {
    super(400, "QUOTA_EXCEEDED", message, details);
  }
}

export class InternalServerError extends HttpError {
  constructor(message = "Internal server error") {
    super(500, "INTERNAL_ERROR", message);
  }
}
