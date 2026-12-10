import { describe, expect, it } from 'vitest';

import { compareMigrations } from '../../ops/backup/migrations.ts';

describe('comparación de migraciones del restore (AUT-31 D3.6)', () => {
  it('AUT-31-AC3: iguales -> nada que hacer', () => {
    expect(compareMigrations(['a', 'b'], ['a', 'b'])).toEqual({ unknown: [], missing: [] });
  });
  it('AUT-31-AC3: la base tiene migraciones que el código no conoce -> unknown (aborta)', () => {
    expect(compareMigrations(['a', 'b', 'c'], ['a', 'b'])).toEqual({ unknown: ['c'], missing: [] });
  });
  it('AUT-31-AC3: a la base le faltan migraciones -> missing (se migra)', () => {
    expect(compareMigrations(['a'], ['a', 'b', 'c'])).toEqual({ unknown: [], missing: ['b', 'c'] });
  });
  it('AUT-31-AC3: ambos casos a la vez y orden irrelevante', () => {
    expect(compareMigrations(['b', 'x'], ['a', 'b'])).toEqual({ unknown: ['x'], missing: ['a'] });
  });
});
