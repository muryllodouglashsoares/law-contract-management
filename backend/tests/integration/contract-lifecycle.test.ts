import type { ContractStatus } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app';
import { prisma } from '../../src/shared/database/prisma';
import { createFixtureContract, createFixtureUser, resetDatabase, type TestFixture } from './helpers/db';
import { clearFault, failAuditAction, installFaultInjection, removeFaultInjection, staleRead } from './helpers/fault';

/**
 * INTEGRIDADE DO CICLO DE VIDA DO CONTRATO (Etapa 2-A).
 *
 * O oráculo da máquina de estados é escrito À MÃO aqui (não importado de src/): se alguém alterar as
 * transições em src/shared/domain/status-map.ts, este arquivo falha e obriga a revisar a regra de negócio.
 * Nenhum estado novo é inventado: são os 9 estados e as transições que o projeto já define.
 */

type S = ContractStatus;
const ALL_STATUSES: S[] = ['RASCUNHO', 'PRONTO_ENVIO', 'APROVADO', 'ENVIADO', 'EM_REVISAO', 'ASSINADO', 'ATIVO', 'ENCERRADO', 'CANCELADO'];

const ALLOWED: Record<S, S[]> = {
  RASCUNHO: ['PRONTO_ENVIO', 'ENVIADO', 'CANCELADO'],
  PRONTO_ENVIO: ['APROVADO', 'ENVIADO', 'RASCUNHO', 'CANCELADO'],
  APROVADO: ['ENVIADO', 'RASCUNHO', 'CANCELADO'],
  ENVIADO: ['EM_REVISAO', 'ASSINADO', 'CANCELADO'],
  EM_REVISAO: ['ENVIADO', 'ASSINADO', 'CANCELADO'],
  ASSINADO: ['ATIVO', 'CANCELADO'],
  ATIVO: ['ENCERRADO'],
  ENCERRADO: [],
  CANCELADO: [],
};

/** Transições que existem no mapa, mas só podem ser feitas pelos endpoints dedicados (approve/reject). */
const ONLY_VIA_DEDICATED_ENDPOINT = (from: S, to: S) => to === 'APROVADO' || ((from === 'PRONTO_ENVIO' || from === 'APROVADO') && to === 'RASCUNHO');

const api = (status: S) => status.toLowerCase();

let app: FastifyInstance;
let admin: TestFixture;
let auth: Record<string, string>;

async function newContract(status: S) {
  return createFixtureContract(admin.officeId, admin.userId, { status, endDate: new Date('2030-12-31T00:00:00Z') });
}

async function setApproval(enabled: boolean) {
  await prisma.office.update({ where: { id: admin.officeId }, data: { requireInternalApproval: enabled } });
}

const patchStatus = (id: string, status: S) => app.inject({ method: 'PATCH', url: `/contracts/${id}/status`, headers: auth, payload: { status: api(status) } });
const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: auth, ...(payload ? { payload } : {}) });

const notificationCount = () => prisma.notification.count({ where: { officeId: admin.officeId } });

/** Tudo que um contrato "possui" e que uma operação rejeitada NÃO pode alterar. */
async function footprint(id: string) {
  const [contract, versions, audit, signatures] = await Promise.all([
    prisma.contract.findUniqueOrThrow({ where: { id } }),
    prisma.contractVersion.count({ where: { contractId: id } }),
    prisma.auditLog.count({ where: { entityId: id } }),
    prisma.contractPublicSignature.count({ where: { contractId: id } }),
  ]);
  return JSON.parse(JSON.stringify({ contract, versions, audit, signatures }));
}

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await resetDatabase();
  await installFaultInjection();
  admin = await createFixtureUser({ role: 'ADMIN' });
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: admin.email, password: admin.password } });
  auth = { authorization: `Bearer ${login.json().accessToken}` };
}, 30_000);

afterEach(async () => {
  await clearFault();
  await setApproval(false);
});

afterAll(async () => {
  await removeFaultInjection();
  await resetDatabase();
  await app.close();
  await prisma.$disconnect();
});

describe('transições de status (PATCH /contracts/:id/status) — matriz completa 9 × 8', () => {
  const pairs = ALL_STATUSES.flatMap((from) => ALL_STATUSES.filter((to) => to !== from).map((to) => [from, to] as const));

  it.each(pairs)('%s → %s', async (from, to) => {
    const contract = await newContract(from);
    const before = await footprint(contract.id);

    const res = await patchStatus(contract.id, to);

    const allowed = ALLOWED[from].includes(to) && !ONLY_VIA_DEDICATED_ENDPOINT(from, to);
    if (allowed) {
      expect(res.statusCode, res.body).toBe(200);
      expect((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).status).toBe(to);
    } else {
      expect(res.statusCode, res.body).toBe(409);
      // transição rejeitada = nada muda: status, versões, auditoria, notificações
      expect(await footprint(contract.id)).toEqual(before);
    }
  });
});

describe('transições com a aprovação interna habilitada no escritório', () => {
  it('não permite pular a revisão: RASCUNHO → enviado e RASCUNHO/ENVIADO → pronto_envio por PATCH são recusados', async () => {
    await setApproval(true);
    const draft = await newContract('RASCUNHO');
    const before = await footprint(draft.id);

    expect((await patchStatus(draft.id, 'ENVIADO')).statusCode).toBe(409);
    expect((await patchStatus(draft.id, 'PRONTO_ENVIO')).statusCode).toBe(409);
    expect(await footprint(draft.id)).toEqual(before);
  });

  it('PRONTO_ENVIO (ainda sem aprovação) não pode ser enviado ao cliente; APROVADO e EM_REVISAO podem', async () => {
    await setApproval(true);
    const waiting = await newContract('PRONTO_ENVIO');
    expect((await patchStatus(waiting.id, 'ENVIADO')).statusCode).toBe(409);
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe('PRONTO_ENVIO');

    const approved = await newContract('APROVADO');
    expect((await patchStatus(approved.id, 'ENVIADO')).statusCode).toBe(200);
    const inReview = await newContract('EM_REVISAO');
    expect((await patchStatus(inReview.id, 'ENVIADO')).statusCode).toBe(200);
  });
});

describe('etapas só alcançáveis pelo endpoint certo, no estado certo', () => {
  it.each([
    ['approve', 'RASCUNHO'],
    ['approve', 'ENVIADO'],
    ['approve', 'APROVADO'], // repetição: aprovar duas vezes
    ['reject', 'RASCUNHO'],
    ['reject', 'ENVIADO'],
    ['submit-review', 'ENVIADO'],
    ['submit-review', 'PRONTO_ENVIO'], // repetição: enviar para revisão duas vezes
  ] as const)('POST /contracts/:id/%s com o contrato em %s → 409 e nada muda', async (action, status) => {
    await setApproval(true);
    const contract = await newContract(status);
    const before = await footprint(contract.id);

    const res = await post(`/contracts/${contract.id}/${action}`, action === 'reject' ? { reason: 'motivo de teste' } : undefined);

    expect(res.statusCode, res.body).toBe(409);
    expect(await footprint(contract.id)).toEqual(before);
  });

  it.each(['RASCUNHO', 'PRONTO_ENVIO', 'APROVADO', 'ENVIADO', 'EM_REVISAO', 'ENCERRADO', 'CANCELADO'] as const)(
    'renovar com o contrato em %s → 409 (só ATIVO/ASSINADO renovam) e nada muda',
    async (status) => {
      const contract = await newContract(status);
      const before = await footprint(contract.id);

      const res = await post(`/contracts/${contract.id}/renew`, { newEndDate: '2032-12-31', adjustmentPercent: 5 });

      expect(res.statusCode, res.body).toBe(409);
      expect(await footprint(contract.id)).toEqual(before);
    },
  );

  it.each(['PRONTO_ENVIO', 'APROVADO', 'ENVIADO', 'EM_REVISAO', 'ASSINADO', 'ATIVO', 'ENCERRADO', 'CANCELADO'] as const)(
    'editar o contrato em %s → 409 (só RASCUNHO é editável): nenhuma versão nova, nada muda',
    async (status) => {
      const contract = await newContract(status);
      const before = await footprint(contract.id);

      const res = await app.inject({ method: 'PATCH', url: `/contracts/${contract.id}`, headers: auth, payload: { object: 'Objeto editado fora do rascunho' } });

      expect(res.statusCode, res.body).toBe(409);
      expect(await footprint(contract.id)).toEqual(before);
    },
  );
});

describe('repetição de operações', () => {
  it('repetir o mesmo PATCH de status devolve 200 sem duplicar auditoria nem notificação', async () => {
    const contract = await newContract('ENVIADO');
    const notificationsBefore = await notificationCount();

    expect((await patchStatus(contract.id, 'ASSINADO')).statusCode).toBe(200);
    const afterFirst = await footprint(contract.id);
    const notificationsAfterFirst = await notificationCount();
    expect((await patchStatus(contract.id, 'ASSINADO')).statusCode).toBe(200);

    expect(await footprint(contract.id)).toEqual(afterFirst);
    expect(await notificationCount()).toBe(notificationsAfterFirst);
    expect(afterFirst.audit).toBe(1);
    expect(notificationsAfterFirst - notificationsBefore).toBe(1);
  });

  it('repetir a renovação com o mesmo corpo (retry após timeout) é recusado: o reajuste não é aplicado duas vezes', async () => {
    const contract = await newContract('ATIVO');
    const body = { newEndDate: '2032-12-31', adjustmentPercent: 10 };

    expect((await post(`/contracts/${contract.id}/renew`, body)).statusCode).toBe(200);
    const afterFirst = await footprint(contract.id);
    const second = await post(`/contracts/${contract.id}/renew`, body);

    expect(second.statusCode, second.body).toBe(400);
    expect(await footprint(contract.id)).toEqual(afterFirst);
    expect(Number(afterFirst.contract.value)).toBe(5500); // 5000 + 10%, uma única vez
  });
});

describe('concorrência no mesmo contrato', () => {
  it('duas mudanças de status contraditórias em paralelo (ENVIADO → assinado × ENVIADO → cancelado): o resultado é sempre uma serialização válida', async () => {
    // CANCELADO é terminal e ASSINADO → CANCELADO é permitido. Serializações válidas: (a) assinar e depois
    // cancelar (ambos 200, final CANCELADO); (b) cancelar primeiro (assinar → 409, final CANCELADO);
    // (c) assinar primeiro e o cancelamento ser recusado por leitura obsoleta (409, final ASSINADO).
    // Inválido: ambos 200 mas final ASSINADO (CANCELADO → ASSINADO), ou auditorias ≠ respostas 200.
    for (let round = 0; round < 8; round += 1) {
      const contract = await newContract('ENVIADO');
      const [signed, canceled] = await Promise.all([patchStatus(contract.id, 'ASSINADO'), patchStatus(contract.id, 'CANCELADO')]);

      expect([signed.statusCode, canceled.statusCode].every((code) => code === 200 || code === 409), `rodada ${round}: ${signed.body} | ${canceled.body}`).toBe(true);
      const final = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
      expect(final.status, `rodada ${round}: estado final`).toBe(canceled.statusCode === 200 ? 'CANCELADO' : 'ASSINADO');
      expect(final.status === 'ASSINADO' ? signed.statusCode : 200, `rodada ${round}: ASSINADO só pode sobrar se o cancelamento foi recusado`).toBe(200);
      // cada 200 que mudou o estado deixou exatamente uma auditoria
      const audits = await prisma.auditLog.count({ where: { entityId: contract.id } });
      const successes = [signed.statusCode, canceled.statusCode].filter((code) => code === 200).length;
      expect(audits, `rodada ${round}: auditorias × respostas 200`).toBe(successes);
    }
  });

  it('leitura obsoleta: o contrato foi CANCELADO por outra operação entre a leitura e a gravação → "assinado" é recusado (409), nunca reabre o contrato', async () => {
    const contract = await newContract('ENVIADO');
    const notificationsBefore = await notificationCount();

    const res = await staleRead({
      table: 'contracts',
      id: contract.id,
      mutate: (tx) => tx.contract.update({ where: { id: contract.id }, data: { status: 'CANCELADO' } }),
      request: () => patchStatus(contract.id, 'ASSINADO'),
    });

    expect(res.statusCode, res.body).toBe(409);
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).status).toBe('CANCELADO');
    expect(await prisma.auditLog.count({ where: { entityId: contract.id } })).toBe(0);
    expect(await notificationCount()).toBe(notificationsBefore);
  });

  it('leitura obsoleta: o rascunho foi enviado por outra operação entre a leitura e a gravação → a edição é recusada (409) e nenhuma versão é criada', async () => {
    const contract = await newContract('RASCUNHO');

    const res = await staleRead({
      table: 'contracts',
      id: contract.id,
      mutate: (tx) => tx.contract.update({ where: { id: contract.id }, data: { status: 'ENVIADO' } }),
      request: () => app.inject({ method: 'PATCH', url: `/contracts/${contract.id}`, headers: auth, payload: { object: 'Edição que chegou tarde demais' } }),
    });

    expect(res.statusCode, res.body).toBe(409);
    const final = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    expect(final.status).toBe('ENVIADO');
    expect(final.object).not.toContain('tarde demais');
    expect(await prisma.contractVersion.count({ where: { contractId: contract.id } })).toBe(1);
  });

  it('duas edições simultâneas do mesmo rascunho: nenhum erro 5xx e as versões ficam únicas e consecutivas', async () => {
    for (let round = 0; round < 6; round += 1) {
      const contract = await newContract('RASCUNHO');
      const results = await Promise.all(
        ['Objeto A', 'Objeto B', 'Objeto C'].map((object) =>
          app.inject({ method: 'PATCH', url: `/contracts/${contract.id}`, headers: auth, payload: { object: `${object} da rodada ${round}` } }),
        ),
      );

      expect(
        results.map((r) => r.statusCode),
        `rodada ${round}: ${results.map((r) => r.body).join(' | ')}`,
      ).toEqual([200, 200, 200]);
      const versions = await prisma.contractVersion.findMany({ where: { contractId: contract.id }, orderBy: { versionNumber: 'asc' } });
      expect(versions.map((v) => v.versionNumber)).toEqual([1, 2, 3, 4]);
    }
  });

  it('renovações simultâneas: exatamente uma é aplicada e o reajuste não é duplicado', async () => {
    const contract = await newContract('ATIVO');
    const results = await Promise.all(
      [0, 1, 2].map(() => post(`/contracts/${contract.id}/renew`, { newEndDate: '2032-12-31', adjustmentPercent: 10 })),
    );

    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode !== 200).every((r) => r.statusCode === 400 || r.statusCode === 409)).toBe(true);
    const final = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
    expect(Number(final.value)).toBe(5500);
    expect(await prisma.contractVersion.count({ where: { contractId: contract.id } })).toBe(2);
  });
});

describe('falha no meio da transação não deixa o contrato em estado intermediário', () => {
  it('falha ao gravar a auditoria do envio: o status NÃO muda e nenhuma notificação é criada', async () => {
    const contract = await newContract('RASCUNHO');
    const notificationsBefore = await notificationCount();
    await failAuditAction('enviou');

    const res = await patchStatus(contract.id, 'ENVIADO');

    expect(res.statusCode).toBe(500);
    expect((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).status).toBe('RASCUNHO');
    expect(await notificationCount()).toBe(notificationsBefore);
    expect(await prisma.auditLog.count({ where: { entityId: contract.id } })).toBe(0);

    // sem a falha, a MESMA operação conclui normalmente (o estado anterior estava íntegro)
    await clearFault();
    expect((await patchStatus(contract.id, 'ENVIADO')).statusCode).toBe(200);
  });

  it('falha ao gravar a auditoria da edição: nem o contrato nem a nova versão são persistidos', async () => {
    const contract = await newContract('RASCUNHO');
    const before = await footprint(contract.id);
    await failAuditAction('atualizou');

    const res = await app.inject({ method: 'PATCH', url: `/contracts/${contract.id}`, headers: auth, payload: { object: 'Objeto que não pode ficar pela metade' } });

    expect(res.statusCode).toBe(500);
    expect(await footprint(contract.id)).toEqual(before);
  });

  it('falha ao gravar a auditoria da renovação: valor, data e versão permanecem os anteriores', async () => {
    const contract = await newContract('ATIVO');
    const before = await footprint(contract.id);
    await failAuditAction('renovou o');

    const res = await post(`/contracts/${contract.id}/renew`, { newEndDate: '2032-12-31', adjustmentPercent: 10 });

    expect(res.statusCode).toBe(500);
    expect(await footprint(contract.id)).toEqual(before);
    expect(Number(before.contract.value)).toBe(5000);
  });
});
