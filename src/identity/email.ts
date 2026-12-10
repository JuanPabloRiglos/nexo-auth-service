// Política global de data-model-mvp.md: trim + minúsculas de la dirección completa, sin reglas
// por proveedor (ni puntos de Gmail ni +tag). La usan el seed y, después, FR-05.
// Los digests con clave (rate limit y auditoría) viven en `pii-hash.ts` (AUT-32).
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
