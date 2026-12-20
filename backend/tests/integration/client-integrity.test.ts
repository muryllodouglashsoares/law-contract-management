import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app';
import { prisma } from '../../src/shared/database/prisma';
import { createFixtureUser, resetDatabase, type TestFixture } from './helpers/db';

/**
 * Corrida em índice único: duas requisições simultâneas passam pela checagem prévia e a segunda
 * esbarra no UNIQUE(officeId, document). Isso é um conflito do cliente (409), nunca um erro 500.
 */

let app: FastifyInstance;
let admin: TestFixture;
let auth: Record<string, string>;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await resetDatabase();
  admin = await createFixtureUser({ role: 'ADMIN' });
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: admin.email, password: admin.password } });
  auth = { authorization: `Bearer ${login.json().accessToken}` };
}, 30_000);

afterAll(async () => {
  await resetDatabase();
  await app.close();
  await prisma.$disconnect();
});

describe('cadastro simultâneo do mesmo documento de cliente', () => {
  it('exatamente um cadastro é criado; os demais recebem 409 (nunca 5xx) e não há duplicidade no banco', async () => {
    for (let round = 0; round < 8; round += 1) {
      const document = `111.444.777-${String(round).padStart(2, '0')}`;
      const results = await Promise.all(
        [0, 1, 2, 3].map((n) =>
          app.inject({ method: 'POST', url: '/clients', headers: auth, payload: { type: 'PF', name: `Cliente ${round}-${n}`, document, email: `c${round}${n}@example.com` } }),
        ),
      );

      expect(results.filter((r) => r.statusCode === 201), `rodada ${round}: ${results.map((r) => r.statusCode).join(',')}`).toHaveLength(1);
      expect(results.filter((r) => r.statusCode !== 201).every((r) => r.statusCode === 409), `rodada ${round}: ${results.map((r) => r.body).join(' | ')}`).toBe(true);
      expect(await prisma.client.count({ where: { officeId: admin.officeId, document } })).toBe(1);
    }
  });
});
