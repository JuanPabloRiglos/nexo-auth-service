// Entrada para correr el servicio como PROCESO REAL (Q12: reinicio de proceso).
import { buildApp } from './app.ts';
import { createPool } from './db.ts';

const port = Number(process.env.SPIKE_PORT);
const jwks = JSON.parse(process.env.SPIKE_JWKS!);
const { app } = await buildApp({ issuer: `http://127.0.0.1:${port}/oidc`, jwks, pool: createPool() });
await app.listen({ port, host: '127.0.0.1' });
console.log('READY');
