import type { PaymentMethod } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app';
import { prisma } from '../../src/shared/database/prisma';
import { createFixtureContract, createFixtureUser, resetDatabase, type TestFixture } from './helpers/db';
import { clearFault, failAuditAction, installFaultInjection, removeFaultInjection, staleRead } from './helpers/fault';

/**
 * INTEGRIDADE DO MÓDULO FINANCEIRO (Etapa 2-C).
 *
 * Valida a consistência das operações que já existem (gerar parcelas, editar, registrar recebimento).
 * Não há gateway de pagamento: "registrar recebimento" é uma baixa manual e auditada.
 */

const METHODS: [string, PaymentMethod][] = [
  ['PIX', 'PIX'],
  ['Boleto', 'BOLETO'],
  ['Dinheiro', 'DINHEIRO'],
  ['Cartão', 'CARTAO'],
  ['Transferência', 'TRANSFERENCIA'],
];

let app: FastifyInstance;
let admin: TestFixture;
let auth: Record<string, string>;

const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: auth, ...(payload ? { payload } : {}) });
const register = (id: string, method = 'Boleto') => post(`/payments/${id}/register`, { method });

async function newPayment(overrides: { value?: number; status?: 'PENDING' | 'PAID' | 'CANCELLED' } = {}) {
  const contract = await createFixtureContract(admin.officeId, admin.userId, { status: 'ATIVO', endDate: new Date('2030-12-31T00:00:00Z') });
  return prisma.payment.create({
    data: {
      officeId: admin.officeId,
      contractId: contract.id,
      installmentNumber: 1,
      installmentTotal: 1,
      value: overrides.value ?? 100,
      dueDate: new Date('2030-01-10T00:00:00Z'),
      status: overrides.status ?? 'PENDING',
    },
  });
}

const auditCount = (paymentId: string) => prisma.auditLog.count({ where: { entityType: 'Payment', entityId: paymentId } });
const row = async (id: string) => JSON.parse(JSON.stringify(await prisma.payment.findUniqueOrThrow({ where: { id } })));
const cents = (value: unknown) => Math.round(Number(value) * 100);

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await resetDatabase();
  await installFaultInjection();
  admin = await createFixtureUser({ role: 'ADMIN' });
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: admin.email, password: admin.password } });
  auth = { authorization: `Bearer ${login.json().accessToken}` };
}, 30_000);

afterEach(clearFault);

afterAll(async () => {
  await removeFaultInjection();
  await resetDatabase();
  await app.close();
  await prisma.$disconnect();
});

describe('registro de recebimento — repetição', () => {
  it('repetir o registro (retry após timeout) devolve 409 e não regrava forma, data nem auditoria', async () => {
    const payment = await newPayment();

    expect((await register(payment.id, 'PIX')).statusCode).toBe(200);
    const afterFirst = await row(payment.id);

    const retry = await register(payment.id, 'Boleto'); // o retry até chega com outro método

    expect(retry.statusCode, retry.body).toBe(409);
    expect(await row(payment.id)).toEqual(afterFirst);
    expect(afterFirst.method).toBe('PIX');
    expect(await auditCount(payment.id)).toBe(1);
  });

  it('parcela cancelada não recebe pagamento (409) e nada muda', async () => {
    const payment = await newPayment({ status: 'CANCELLED' });
    const before = await row(payment.id);

    expect((await register(payment.id)).statusCode).toBe(409);
    expect(await row(payment.id)).toEqual(before);
    expect(await auditCount(payment.id)).toBe(0);
  });

  it('parcela já paga não pode ser editada (409) e nada muda', async () => {
    const payment = await newPayment();
    await register(payment.id, 'PIX');
    const before = await row(payment.id);

    const res = await app.inject({ method: 'PATCH', url: `/payments/${payment.id}`, headers: auth, payload: { value: 1 } });

    expect(res.statusCode).toBe(409);
    expect(await row(payment.id)).toEqual(before);
  });
});

describe('registro de recebimento — concorrência', () => {
  it('cinco requisições simultâneas para a mesma parcela: exatamente uma vence; as demais recebem 409; uma única auditoria', async () => {
    for (let round = 0; round < 5; round += 1) {
      const payment = await newPayment();

      const results = await Promise.all(METHODS.map(([method]) => register(payment.id, method)));

      const winners = results.map((res, index) => ({ res, index })).filter(({ res }) => res.statusCode === 200);
      expect(winners, `rodada ${round}: ${results.map((r) => r.statusCode).join(',')}`).toHaveLength(1);
      expect(results.filter((r) => r.statusCode !== 200).every((r) => r.statusCode === 409)).toBe(true);

      const final = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(final.status).toBe('PAID');
      // a forma de pagamento gravada é a da requisição vencedora, não a de uma perdedora
      expect(final.method, `rodada ${round}`).toBe(METHODS[winners[0]!.index]![1]);
      expect(await auditCount(payment.id), `rodada ${round}: auditorias`).toBe(1);
    }
  });

  it('leitura obsoleta: outra operação já baixou a parcela entre a leitura e a gravação → a requisição é recusada (409) e não sobrescreve a baixa', async () => {
    const payment = await newPayment();
    const paidAt = new Date('2030-01-05T12:00:00Z');

    const res = await staleRead({
      table: 'payments',
      id: payment.id,
      mutate: (tx) => tx.payment.update({ where: { id: payment.id }, data: { status: 'PAID', method: 'DINHEIRO', paidAt } }),
      request: () => register(payment.id, 'PIX'),
    });

    expect(res.statusCode, res.body).toBe(409);
    const final = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(final.method).toBe('DINHEIRO');
    expect(final.paidAt?.toISOString()).toBe(paidAt.toISOString());
    expect(await auditCount(payment.id)).toBe(0); // a baixa "por fora" não passou por este serviço; a recusada não audita
  });

  it('leitura obsoleta: a parcela foi baixada entre a leitura e a edição → a edição é recusada (409) e o valor da parcela paga não muda', async () => {
    const payment = await newPayment({ value: 100 });

    const res = await staleRead({
      table: 'payments',
      id: payment.id,
      mutate: (tx) => tx.payment.update({ where: { id: payment.id }, data: { status: 'PAID', method: 'PIX', paidAt: new Date() } }),
      request: () => app.inject({ method: 'PATCH', url: `/payments/${payment.id}`, headers: auth, payload: { value: 999 } }),
    });

    expect(res.statusCode, res.body).toBe(409);
    const final = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(Number(final.value)).toBe(100);
    expect(await auditCount(payment.id)).toBe(0);
  });
});

describe('falha no meio da transação não produz duplicidade nem inconsistência', () => {
  it('falha ao auditar o recebimento: a parcela continua PENDENTE (sem forma/data de pagamento) e o retry conclui uma única vez', async () => {
    const payment = await newPayment();
    const before = await row(payment.id);
    await failAuditAction('registrou pagamento de');

    const failed = await register(payment.id, 'Boleto');

    expect(failed.statusCode).toBe(500);
    expect(await row(payment.id)).toEqual(before);
    expect(await auditCount(payment.id)).toBe(0);

    await clearFault();
    expect((await register(payment.id, 'Boleto')).statusCode).toBe(200);
    expect(await auditCount(payment.id)).toBe(1);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PAID');
  });

  it('falha ao auditar a edição da parcela: o valor anterior é mantido', async () => {
    const payment = await newPayment({ value: 100 });
    const before = await row(payment.id);
    await failAuditAction('atualizou o pagamento de');

    const res = await app.inject({ method: 'PATCH', url: `/payments/${payment.id}`, headers: auth, payload: { value: 250 } });

    expect(res.statusCode).toBe(500);
    expect(await row(payment.id)).toEqual(before);
  });

  it('falha ao auditar a geração de parcelas: nenhuma parcela é criada e a nova tentativa gera o parcelamento completo uma única vez', async () => {
    const contract = await createFixtureContract(admin.officeId, admin.userId, { status: 'ATIVO' });
    const body = { contractId: contract.id, totalValue: 1000, installmentCount: 4, firstDueDate: '2030-02-10' };
    await failAuditAction('gerou as parcelas do');

    expect((await post('/payments/installments/generate', body)).statusCode).toBe(500);
    expect(await prisma.payment.count({ where: { contractId: contract.id } })).toBe(0);

    await clearFault();
    expect((await post('/payments/installments/generate', body)).statusCode).toBeLessThan(300);
    expect(await prisma.payment.count({ where: { contractId: contract.id } })).toBe(4);
  });
});

describe('consistência entre parcelas, valores recebidos e indicadores', () => {
  it('após gerar, registrar (com repetições e concorrência) e consultar, o resumo bate com a soma exata das parcelas', async () => {
    const contract = await createFixtureContract(admin.officeId, admin.userId, { status: 'ATIVO', endDate: new Date('2031-12-31T00:00:00Z') });
    const generated = await post('/payments/installments/generate', { contractId: contract.id, totalValue: 1000.01, installmentCount: 3, firstDueDate: '2030-03-10' });
    expect(generated.statusCode, generated.body).toBeLessThan(300);

    const installments = await prisma.payment.findMany({ where: { contractId: contract.id }, orderBy: { installmentNumber: 'asc' } });
    expect(installments).toHaveLength(3);
    expect(installments.reduce((sum, p) => sum + cents(p.value), 0)).toBe(100001); // soma exata em centavos

    // 1ª parcela: 3 requisições simultâneas + 1 repetição; 3ª parcela: 1 registro
    await Promise.all([register(installments[0]!.id, 'PIX'), register(installments[0]!.id, 'PIX'), register(installments[0]!.id, 'Boleto')]);
    await register(installments[0]!.id, 'PIX');
    await register(installments[2]!.id, 'Transferência');

    const after = await prisma.payment.findMany({ where: { contractId: contract.id } });
    const paidCents = after.filter((p) => p.status === 'PAID').reduce((sum, p) => sum + cents(p.value), 0);
    const pendingCents = after.filter((p) => p.status === 'PENDING').reduce((sum, p) => sum + cents(p.value), 0);
    expect(after.filter((p) => p.status === 'PAID')).toHaveLength(2);
    expect(paidCents + pendingCents).toBe(100001);

    const summary = (await app.inject({ method: 'GET', url: '/payments/summary', headers: auth })).json();
    // o escritório de teste tem outras parcelas dos testes acima: o resumo precisa bater com o TOTAL do banco
    const everything = await prisma.payment.findMany({ where: { officeId: admin.officeId } });
    const sumCents = (status: string) => everything.filter((p) => p.status === status).reduce((acc, p) => acc + cents(p.value), 0);
    expect(cents(summary.totalPaid)).toBe(sumCents('PAID'));
    expect(cents(summary.totalPending) + cents(summary.totalOverdue)).toBe(sumCents('PENDING'));

    // 1 auditoria de registro por parcela paga, nunca mais
    for (const paid of after.filter((p) => p.status === 'PAID')) expect(await auditCount(paid.id)).toBe(1);

    // a listagem exibe "pago" exatamente para as parcelas pagas do contrato
    const list = (await app.inject({ method: 'GET', url: `/payments?contractId=${contract.id}&pageSize=50`, headers: auth })).json();
    expect(list.data.filter((p: { status: string }) => p.status === 'pago')).toHaveLength(2);
    expect(list.data).toHaveLength(3);
  });
});
