import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// AUT-35: el workflow de CI no tiene parser YAML en el repo; se chequean por texto las reglas que no pueden romperse.
const workflow = readFileSync(new URL('../../.github/workflows/ci-cd.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const lines = workflow.split('\n');

describe('ci-cd.yml (AUT-35)', () => {
  it('AUT-35-AC1: dispara en pull_request y push a main y dev, con permisos de solo lectura y sin cancelar corridas', () => {
    expect(workflow).toMatch(/^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main, dev\]$/m);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow).toContain('group: ci-cd-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}');
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    const deploy = workflow.slice(workflow.indexOf('\n  deploy:'));
    expect(deploy).toMatch(/concurrency:\n {6}group: deploy-\$\{\{ github.repository \}\}\n {6}cancel-in-progress: false/);
    expect(workflow).toMatch(/test:[\s\S]*timeout-minutes: \d+[\s\S]*deploy:[\s\S]*timeout-minutes: 10/);
  });

  it('AUT-35-AC2: el job test usa Postgres 18.4-alpine en 5437 y corre pnpm verify con lockfile congelado', () => {
    expect(workflow).toContain('image: postgres:18.4-alpine');
    expect(workflow).toContain('- 5437:5432');
    expect(workflow).toContain('--health-cmd');
    expect(workflow).toContain('pnpm install --frozen-lockfile');
    expect(workflow).toMatch(/- run: pnpm verify$/m);
  });

  it('AUT-35-AC3: el deploy solo corre en push a main con VPS_DEPLOY=true y después de test', () => {
    const deploy = workflow.slice(workflow.indexOf('\n  deploy:'));
    expect(deploy).toContain('needs: test');
    expect(deploy).toContain("github.event_name == 'push'");
    expect(deploy).toContain("github.ref == 'refs/heads/main'");
    expect(deploy).toContain("vars.VPS_DEPLOY == 'true'");
  });

  it('AUT-35-AC4: los secrets solo entran por env (nunca interpolados en run) y no hay valores literales', () => {
    const withSecrets = lines.filter((l) => l.includes('secrets.') && !l.trim().startsWith('#'));
    expect(withSecrets.length).toBe(3);
    for (const l of withSecrets) expect(l).toMatch(/^ {10}[A-Z_]+: \$\{\{ secrets\.[A-Z_]+ \}\}$/);
    expect(workflow).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
  });

  it('AUT-35-AC4b: ningún run: contiene ${{ (se comprueba que haya bloques run y que se hayan leído líneas)', () => {
    const runs: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]!);
      if (!m) continue;
      if (m[2] && !/^[|>]/.test(m[2])) { runs.push(m[2]); continue; }
      const indent = m[1]!.length;
      for (let j = i + 1; j < lines.length && (lines[j]!.trim() === '' || lines[j]!.search(/\S/) > indent); j++) runs.push(lines[j]!);
    }
    expect(runs.length).toBeGreaterThan(8);
    expect(runs.some((l) => l.includes('ssh '))).toBe(true);
    expect(runs.filter((l) => l.includes('${{'))).toEqual([]);
  });

  it('AUT-35-AC4c: ssh no pregunta ni cuelga y exige la huella conocida', () => {
    expect(workflow).toContain('ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes');
  });

  it('AUT-35-AC5: toda action está fijada al menos a una versión mayor', () => {
    const uses = lines.filter((l) => /\buses:/.test(l));
    expect(uses.length).toBeGreaterThanOrEqual(3);
    for (const l of uses) expect(l).toMatch(/uses: [\w.-]+\/[\w.-]+@v\d+/);
  });
});
