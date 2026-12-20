import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app';
import { prisma } from '../../src/shared/database/prisma';
import { createFixtureContract, createFixtureUser, resetDatabase, type TestFixture } from './helpers/db';
import { clearFault, failAuditAction, installFaultInjection, removeFaultInjection, staleRead } from './helpers/fault';

/**
 * INTEGRIDADE DO ACEITE ELETRÔNICO (Etapa 2-B) — complementa public-signature.test.ts.
 *
 * O que JÁ está coberto lá e não é repetido aqui: link expirado, link reutilizado, link substituído por um
 * novo, status incompatível, duas assinaturas simultâneas do mesmo token (exatamente uma vale), vínculo
 * com a versão exata e token fora do banco em texto puro.
 *
 * Aqui: (1) invariante "um único link ativo por contrato" sob geração concorrente; (2) atomicidade sob falha
 * na geração e no aceite; (3) corridas entre assinar, cancelar e gerar um novo link.
 * A assinatura continua sendo ELETRÔNICA SIMPLES (sem ICP-Brasil).
 */

const CPF = '529.982.247-25';

let app: FastifyInstance;
let lawyer: TestFixture;
let auth: Record<string, string>;

const generate = (contractId: string) => app.inject({ method: 'POST', url: `/contracts/${contractId}/signature-links`, headers: auth });
const tokenOf = (res: { json: () => { url: string } }) => res.json().url.split('/assinar/')[1]!;
const view = (token: string) => app.inject({ method: 'GET', url: `/public/signatures/${token}` });
const sign = (token: string) =>
  app.inject({ method: 'POST', url: `/public/signatures/${token}/sign`, payload: { signerName: 'Maria da Silva', signerDocument: CPF, consent: true } });

const newContract = () => createFixtureContract(lawyer.officeId, lawyer.userId, { status: 'ENVIADO', endDate: new Date('2030-12-31T00:00:00Z') });
const activeLinks = (contractId: string) =>
  prisma.contractPublicSignature.count({ where: { contractId, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } });

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await resetDatabase();
  await installFaultInjection();
  lawyer = await createFixtureUser({ role: 'LAWYER' });
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: lawyer.email, password: lawyer.password } });
  auth = { authorization: `Bearer ${login.json().accessToken}` };
}, 30_000);

afterEach(clearFault);

afterAll(async () => {
  await removeFaultInjection();
  await resetDatabase();
  await app.close();
  await prisma.$disconnect();
});

describe('um único link ativo por contrato', () => {
  it('gerações simultâneas de link: ao final existe exatamente UM link ativo e só o token mais novo é aceito', async () => {
    for (let round = 0; round < 6; round += 1) {
      const contract = await newContract();

      const results = await Promise.all([0, 1, 2, 3].map(() => generate(contract.id)));

      expect(results.map((r) => r.statusCode), `rodada ${round}: ${results.map((r) => r.body).join(' | ')}`).toEqual([201, 201, 201, 201]);
      expect(await activeLinks(contract.id), `rodada ${round}: links ativos`).toBe(1);

      // exatamente um dos quatro tokens devolvidos ainda abre a página de aceite (os demais foram revogados)
      const pages = await Promise.all(results.map((r) => view(tokenOf(r))));
      expect(pages.filter((p) => p.statusCode === 200), `rodada ${round}: tokens utilizáveis`).toHaveLength(1);
    }
  });
});

describe('falha no meio da transação', () => {
  it('falha ao gerar um novo link: o link anterior continua válido (nada é revogado pela metade) e nenhum link novo é gravado', async () => {
    const contract = await newContract();
    const first = await generate(contract.id);
    expect(first.statusCode).toBe(201);
    await failAuditAction('gerou link de aceite eletrônico do');

    const failed = await generate(contract.id);

    expect(failed.statusCode).toBe(500);
    expect(await prisma.contractPublicSignature.count({ where: { contractId: contract.id } })).toBe(1);
    expect((await view(tokenOf(first))).statusCode).toBe(200); // o link anterior segue utilizável

    await clearFault();
    const retry = await generate(contract.id);
    expect(retry.statusCode).toBe(201);
    expect((await view(tokenOf(first))).statusCode).toBe(410); // agora sim foi substituído
    expect(await activeLinks(contract.id)).toBe(1);
  });

  it('falha ao gravar o aceite: o link NÃO é consumido, o contrato continua ENVIADO e o mesmo token assina depois, uma única vez', async () => {
    const contract = await newContract();
    const token = tokenOf(await generate(contract.id));
    const notificationsBefore = await prisma.notification.count({ where: { officeId: lawyer.officeId } });
    await failAuditAction('assinou eletronicamente');

    const failed = await sign(token);

    expect(failed.statusCode).toBe(500);
    const link = await prisma.contractPublicSignature.findFirstOrThrow({ where: { contractId: contract.id } });
    expect(link.usedAt).toBeNull();
    expect(link.signedAt).toBeNull();
    expect(link.signerName).toBeNull();
    expect(link.signatureHash).toBeNull();
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).status).toBe('ENVIADO');
    expect(await prisma.notification.count({ where: { officeId: lawyer.officeId } })).toBe(notificationsBefore);

    await clearFault();
    expect((await sign(token)).statusCode).toBe(201);
    expect((await sign(token)).statusCode).toBe(410); // já consumido
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).status).toBe('ASSINADO');
    expect(await prisma.contractPublicSignature.count({ where: { contractId: contract.id, signedAt: { not: null } } })).toBe(1);
  });
});

describe('corridas entre assinar, cancelar e gerar um novo link', () => {
  it('leitura obsoleta: o contrato foi cancelado entre a leitura e a geração → o link NÃO é criado (409)', async () => {
    const contract = await newContract();

    const res = await staleRead({
      table: 'contracts',
      id: contract.id,
      mutate: (tx) => tx.contract.update({ where: { id: contract.id }, data: { status: 'CANCELADO' } }),
      request: () => generate(contract.id),
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(await prisma.contractPublicSignature.count({ where: { contractId: contract.id } })).toBe(0);
  });

  it('assinar × gerar novo link ao mesmo tempo: nunca sobra link ativo para um contrato já assinado, e no máximo um link fica ativo', async () => {
    for (let round = 0; round < 6; round += 1) {
      const contract = await newContract();
      const token = tokenOf(await generate(contract.id));

      const [signed, regenerated] = await Promise.all([sign(token), generate(contract.id)]);

      expect([201, 410]).toContain(signed.statusCode); // 410 = o novo link revogou o antigo antes da assinatura
      expect([201, 409]).toContain(regenerated.statusCode); // 409 = o contrato já estava assinado
      const final = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
      const active = await activeLinks(contract.id);
      expect(active, `rodada ${round}: links ativos`).toBeLessThanOrEqual(1);
      if (final.status === 'ASSINADO') {
        expect(signed.statusCode, `rodada ${round}`).toBe(201);
        expect(active, `rodada ${round}: contrato assinado não pode ter link ativo`).toBe(0);
        expect(await prisma.contractPublicSignature.count({ where: { contractId: contract.id, signedAt: { not: null } } })).toBe(1);
      } else {
        expect(signed.statusCode, `rodada ${round}`).toBe(410);
        expect(final.status).toBe('ENVIADO');
      }
    }
  });
});
