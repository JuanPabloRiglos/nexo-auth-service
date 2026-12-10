export type RecoveryErrorCode = 'VALIDATION_FAILED' | 'RECOVERY_TOKEN_INVALID';

export type RecoveryErrorDetail = { field: string; code: string };

// AUT-29: errores de dominio de la recuperación. `RECOVERY_TOKEN_INVALID` es siempre el mismo cuerpo, sea cual sea el
// motivo (inexistente, vencido, usado, reemplazado o persona suspendida): el motivo solo va a la auditoría.
export class RecoveryError extends Error {
  readonly code: RecoveryErrorCode;
  readonly details: readonly RecoveryErrorDetail[] | undefined;

  constructor(code: RecoveryErrorCode, details?: readonly RecoveryErrorDetail[]) {
    super(code);
    this.code = code;
    this.details = details;
  }
}
