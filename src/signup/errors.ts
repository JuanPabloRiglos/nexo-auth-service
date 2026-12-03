export type SignupErrorCode =
  | 'VALIDATION_FAILED' | 'SIGNUP_CLOSED' | 'CODE_INVALID' | 'CODE_EXPIRED'
  | 'ACCOUNT_UNAVAILABLE' | 'ACCOUNT_EXISTS';

export type ErrorDetail = { field: string; code: string; attemptsLeft?: number };

export class SignupError extends Error {
  readonly code: SignupErrorCode;
  readonly details: readonly ErrorDetail[] | undefined;

  constructor(code: SignupErrorCode, details?: readonly ErrorDetail[]) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export class CodeInvalidError extends SignupError {
  constructor(attemptsLeft: number) {
    super('CODE_INVALID', [{ field: 'code', code: 'CODE_INVALID', attemptsLeft }]);
  }
}

export class CodeExpiredError extends SignupError {
  constructor() {
    super('CODE_EXPIRED');
  }
}

export class SignupRateLimitError extends Error {
  readonly retryAfterS: number;

  constructor(retryAfterS: number) {
    super('RATE_LIMITED');
    this.retryAfterS = retryAfterS;
  }
}
