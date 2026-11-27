// Política global de data-model-mvp.md: trim + minúsculas de la dirección completa, sin reglas
// por proveedor (ni puntos de Gmail ni +tag). La usan el seed y, después, FR-05.
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
