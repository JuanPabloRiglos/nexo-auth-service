import { hash, verify } from '@node-rs/argon2';

// Argon2id m=19456 KiB (19 MiB), t=2, p=1, salida de 32 B: FR-04 y el mínimo de OWASP. El
// algoritmo por defecto de la librería es Argon2id; `Algorithm` es un const enum ambiental y
// no se importa (isolatedModules). El test fija el prefijo PHC, que falla si el default cambia.
const PARAMS = { memoryCost: 19456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export const hashPassword = (password: string): Promise<string> => hash(password, PARAMS);

// false ante hash mal formado: el llamador solo necesita saber si el password coincide.
export const verifyPassword = async (passwordHash: string, password: string): Promise<boolean> => {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
};
