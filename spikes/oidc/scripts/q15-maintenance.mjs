// Q15: mantenimiento y advisories de oidc-provider. Uso: node scripts/q15-maintenance.mjs
import { execFileSync } from 'node:child_process';

const sh = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' && cmd !== 'gh' }); }
  catch (e) { return (e.stdout ?? '') + (e.stderr ?? '') + `\n[exit ${e.status}]`; }
};
const pkg = process.argv[2] ?? 'oidc-provider';
const meta = JSON.parse(sh('npm', ['view', pkg, '--json']));
const time = meta.time;
const versions = Object.entries(time).filter(([v]) => /^\d+\.\d+\.\d+$/.test(v));
const since = Date.now() - 365 * 864e5;
const last12 = versions.filter(([, d]) => new Date(d).getTime() >= since);
console.log(`package=${pkg} latest=${meta['dist-tags'].latest} (${time[meta['dist-tags'].latest]})`);
console.log(`maintainers=${JSON.stringify(meta.maintainers)}`);
console.log(`releases en 12 meses: ${last12.length}`);
console.log(last12.map(([v, d]) => `  ${v} ${d.slice(0, 10)}`).join('\n'));
console.log(`repo=${meta.repository?.url} license=${meta.license}`);
console.log('--- pnpm audit --prod ---');
console.log(sh('pnpm', ['audit', '--prod']));
console.log('--- GitHub Advisory Database ---');
console.log(sh('gh', ['api', `/advisories?ecosystem=npm&affects=${pkg}&per_page=100`, '--jq', '.[] | [.ghsa_id,.severity,.summary,(.vulnerabilities[]|select(.package.name=="'+pkg+'")|.vulnerable_version_range+" -> "+(.first_patched_version//"sin parche")),.published_at[0:10]] | @tsv']));
