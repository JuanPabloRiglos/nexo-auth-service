import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.ts';
import { describeRequestError } from '../../src/observability/logger.ts';
import { buildTestConfig } from '../helpers/config.ts';
import { captureLogs } from '../helpers/logs.ts';

// Error con la forma del de pg: `severity`, SQLSTATE en `code` y el valor de entrada en el message.
const pgLikeError = (): Error =>
  Object.assign(new Error('invalid input syntax for type uuid: "VALOR-SENSIBLE-123"'), {
    name: 'error',
    severity: 'ERROR',
    code: '22P02',
  });

describe('logs de errores de request', () => {
  let app: ReturnType<typeof buildApp> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('AUT-6-AC6: describeRequestError de un error de pg deja solo name y SQLSTATE, sin message', () => {
    const described = describeRequestError(pgLikeError());
    expect(described).toEqual({ name: 'error', pgCode: '22P02' });
    expect(JSON.stringify(described)).not.toContain('VALOR-SENSIBLE');
    expect(describeRequestError(new Error('mensaje legible'))).toMatchObject({ message: 'mensaje legible' });
  });

  it('AUT-6-AC6: el handler global de errores no loguea el message de un error de pg y responde 500 con envelope', async () => {
    const logs = captureLogs();
    app = buildApp(buildTestConfig({ LOG_LEVEL: 'info' }), { logStream: logs.stream });
    app.get('/boom', async () => {
      throw pgLikeError();
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ type: 'internal_error', code: 'INTERNAL_ERROR' });
    const text = logs.raw().join('\n');
    expect(text).toContain('22P02');
    expect(text).not.toContain('VALOR-SENSIBLE');
  });
});
