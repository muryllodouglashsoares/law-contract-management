#!/usr/bin/env node
/**
 * Teste de carga MODESTO e reprodutível do LexContract (sem dependências além do Node 20+).
 *
 * Regras de segurança:
 *  - só roda contra loopback (localhost / 127.0.0.1 / ::1): recusa qualquer outro host, sem override;
 *  - usa apenas dados sintéticos (veja load/seed-load-data.ts);
 *  - concorrência e duração padrão são conservadoras.
 *
 * Uso (API local já em execução, banco lexcontract_load já populado):
 *   node load/run-load.mjs
 *
 * Variáveis: LOAD_BASE_URL (padrão http://127.0.0.1:3333), LOAD_EMAIL, LOAD_PASSWORD,
 *            LOAD_CONCURRENCY (8), LOAD_DURATION_S (15), LOAD_WARMUP_S (3), LOAD_LOGIN_CONCURRENCY (2).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const BASE_URL = process.env.LOAD_BASE_URL ?? 'http://127.0.0.1:3333';
const EMAIL = process.env.LOAD_EMAIL ?? 'carga-admin@escritorio-sintetico.test';
const PASSWORD = process.env.LOAD_PASSWORD ?? 'Carga@12345';
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 8);
const LOGIN_CONCURRENCY = Number(process.env.LOAD_LOGIN_CONCURRENCY ?? 2);
const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 15);
const WARMUP_S = Number(process.env.LOAD_WARMUP_S ?? 3);

const host = new URL(BASE_URL).hostname;
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`Recusado: "${host}" não é loopback. Testes de carga rodam SOMENTE contra a própria máquina (nunca produção).`);
  process.exit(2);
}
if (CONCURRENCY > 32 || DURATION_S > 120) {
  console.error('Recusado: concorrência > 32 ou duração > 120 s não é um teste "modesto". Ajuste conscientemente o script se precisar.');
  process.exit(2);
}

const json = (res) => res.json();

async function login() {
  const res = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (res.status !== 200) throw new Error(`login falhou (${res.status}): rode o seed e confira LOAD_EMAIL/LOAD_PASSWORD`);
  return (await json(res)).accessToken;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function runScenario(scenario, token, concurrency) {
  const latencies = [];
  const statuses = new Map();
  let errors = 0;
  const run = async (seconds, record) => {
    const deadline = performance.now() + seconds * 1000;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (performance.now() < deadline) {
          const started = performance.now();
          let status = 0;
          try {
            const res = await fetch(`${BASE_URL}${scenario.path}`, {
              method: scenario.method ?? 'GET',
              headers: { ...(scenario.auth === false ? {} : { authorization: `Bearer ${token}` }), ...(scenario.body ? { 'content-type': 'application/json' } : {}) },
              ...(scenario.body ? { body: JSON.stringify(scenario.body) } : {}),
            });
            status = res.status;
            await res.arrayBuffer();
          } catch {
            status = 0;
          }
          const elapsed = performance.now() - started;
          if (record) {
            latencies.push(elapsed);
            statuses.set(status, (statuses.get(status) ?? 0) + 1);
            if (status < 200 || status >= 300) errors += 1;
          }
        }
      }),
    );
  };

  await run(WARMUP_S, false);
  const t0 = performance.now();
  await run(DURATION_S, true);
  const wall = (performance.now() - t0) / 1000;

  latencies.sort((a, b) => a - b);
  const total = latencies.length;
  return {
    name: scenario.name,
    path: `${scenario.method ?? 'GET'} ${scenario.path}`,
    concurrency,
    requests: total,
    throughputRps: Number((total / wall).toFixed(1)),
    avgMs: Number((latencies.reduce((a, b) => a + b, 0) / Math.max(total, 1)).toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(1)),
    p95Ms: Number(percentile(latencies, 95).toFixed(1)),
    p99Ms: Number(percentile(latencies, 99).toFixed(1)),
    maxMs: Number((latencies[total - 1] ?? 0).toFixed(1)),
    errorRatePct: Number(((errors / Math.max(total, 1)) * 100).toFixed(2)),
    statuses: Object.fromEntries([...statuses.entries()].sort()),
  };
}

async function main() {
  const health = await fetch(`${BASE_URL}/health/db`).catch(() => null);
  if (!health || health.status !== 200) throw new Error('API local indisponível ou sem banco (/health/db). Suba o backend antes.');

  const token = await login();
  const auth = { headers: { authorization: `Bearer ${token}` } };
  const list = await json(await fetch(`${BASE_URL}/contracts?page=1&pageSize=1`, auth));
  const contractId = list.data?.[0]?.id;
  const total = list.pagination?.total ?? list.total;
  if (!contractId) throw new Error('nenhum contrato encontrado: rode `npm run load:seed`');

  const scenarios = [
    { name: 'auth: login', method: 'POST', path: '/auth/login', auth: false, body: { email: EMAIL, password: PASSWORD }, concurrency: LOGIN_CONCURRENCY },
    { name: 'contratos: listagem (20/pág.)', path: '/contracts?page=1&pageSize=20' },
    { name: 'contratos: filtro status + busca', path: '/contracts?page=1&pageSize=20&status=ativo&search=sint%C3%A9tica' },
    { name: 'contratos: detalhe', path: `/contracts/${contractId}` },
    { name: 'dashboard: resumo', path: '/dashboard/summary' },
    { name: 'dashboard: recebíveis', path: '/dashboard/receivables?period=this_month&page=1&pageSize=20' },
    { name: 'busca global', path: '/search/global?q=Sint%C3%A9tico' },
    { name: 'pagamentos: listagem (20/pág.)', path: '/payments?page=1&pageSize=20' },
    { name: 'pagamentos: resumo', path: '/payments/summary' },
  ];

  const env = {
    baseUrl: BASE_URL,
    node: process.version,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model,
    memoryGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    platform: `${os.platform()} ${os.release()}`,
    concurrency: CONCURRENCY,
    durationS: DURATION_S,
    warmupS: WARMUP_S,
    contractsInDb: total,
    startedAt: new Date().toISOString(),
  };
  console.log('Ambiente:', JSON.stringify(env));

  const results = [];
  for (const scenario of scenarios) {
    const result = await runScenario(scenario, token, scenario.concurrency ?? CONCURRENCY);
    results.push(result);
    console.log(`${result.name.padEnd(34)} ${String(result.throughputRps).padStart(7)} req/s  média ${String(result.avgMs).padStart(7)} ms  p95 ${String(result.p95Ms).padStart(7)} ms  erros ${result.errorRatePct}%  ${JSON.stringify(result.statuses)}`);
  }

  mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
  const file = new URL('./results/latest.json', import.meta.url);
  writeFileSync(file, JSON.stringify({ env, results }, null, 2));
  console.log(`\nResultado completo: load/results/latest.json`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
