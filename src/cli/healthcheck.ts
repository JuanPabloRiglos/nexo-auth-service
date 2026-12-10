// HEALTHCHECK de la imagen (AUT-30 D3): liveness sin `curl` en el contenedor. No importa `loadConfig`: no debe fallar por
// configuración. Exit 0 si `/livez` responde 200, 1 si no.
const port = process.env.PORT ?? '3100';

try {
  const response = await fetch(`http://127.0.0.1:${port}/livez`, { signal: AbortSignal.timeout(2000) });
  process.exitCode = response.status === 200 ? 0 : 1;
} catch {
  process.exitCode = 1;
}
