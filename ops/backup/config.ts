// Variables de los scripts de ops/backup/ (AUT-31). No las lee `loadConfig`: son del operador, no del servicio.
// Los errores nombran la variable, nunca el valor.
export type Env = Record<string, string | undefined>;

export const required = (env: Env, name: string): string => {
  const value = env[name];
  if (!value) throw new Error(`falta la variable ${name}`);
  return value;
};

export const optional = (env: Env, name: string, fallback: string): string => env[name] || fallback;

export const positiveInt = (env: Env, name: string, fallback: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} debe ser un entero >= 1`);
  return value;
};
