/**
 * Gera dados SINTÉTICOS para os testes de carga. Executar somente contra um banco dedicado cujo nome
 * termine em "_load" (ex.: lexcontract_load). O script APAGA os dados de negócio do banco antes de gerar.
 *
 *   npm run load:seed        (com DATABASE_URL apontando para lexcontract_load)
 *
 * Nenhum dado real é usado: nomes, documentos e e-mails são fictícios (domínio .test).
 */
import { hashPassword } from '../src/shared/auth/password';
import { prisma } from '../src/shared/database/prisma';

function assertLoadDatabase(): void {
  const raw = process.env.DATABASE_URL ?? '';
  let database = '';
  try {
    database = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ''));
  } catch {
    // cai na recusa abaixo
  }
  if (!/_load$/.test(database)) {
    throw new Error(`Recusado: DATABASE_URL aponta para "${database || '(indefinido)'}". Este script apaga dados: use um banco terminado em "_load" (ex.: lexcontract_load).`);
  }
}

const CLIENTS = Number(process.env.LOAD_CLIENTS ?? 200);
const CONTRACTS = Number(process.env.LOAD_CONTRACTS ?? 1000);
export const LOAD_EMAIL = 'carga-admin@escritorio-sintetico.test';
export const LOAD_PASSWORD = process.env.LOAD_PASSWORD ?? 'Carga@12345';

const STATUSES = ['RASCUNHO', 'PRONTO_ENVIO', 'ENVIADO', 'ASSINADO', 'ATIVO', 'ATIVO', 'ATIVO', 'ENCERRADO', 'CANCELADO'] as const;

async function main(): Promise<void> {
  assertLoadDatabase();
  const started = Date.now();

  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "audit_logs", "notifications", "payments", "documents", "contract_public_signatures", "contract_versions", "contracts", "contract_templates", "clients", "users", "offices" RESTART IDENTITY CASCADE',
  );

  const office = await prisma.office.create({
    data: { name: 'Escritório Sintético de Carga', email: 'contato@escritorio-sintetico.test', document: 'SINTETICO-0001' },
  });
  const passwordHash = await hashPassword(LOAD_PASSWORD);
  const admin = await prisma.user.create({
    data: { officeId: office.id, name: 'Admin Sintético', email: LOAD_EMAIL, passwordHash, role: 'ADMIN', status: 'ACTIVE' },
  });
  const template = await prisma.contractTemplate.create({
    data: { officeId: office.id, name: 'Modelo sintético', content: 'Contrato sintético entre {{advogado.escritorio}} e {{cliente.nome}}.' },
  });

  await prisma.client.createMany({
    data: Array.from({ length: CLIENTS }, (_, i) => ({
      officeId: office.id,
      type: 'PF' as const,
      name: `Cliente Sintético ${String(i + 1).padStart(4, '0')}`,
      document: `SINT-${String(i + 1).padStart(6, '0')}`,
      email: `cliente${i + 1}@sintetico.test`,
    })),
  });
  const clients = await prisma.client.findMany({ where: { officeId: office.id }, select: { id: true }, orderBy: { name: 'asc' } });

  await prisma.contract.createMany({
    data: Array.from({ length: CONTRACTS }, (_, i) => {
      const status = STATUSES[i % STATUSES.length]!;
      return {
        officeId: office.id,
        clientId: clients[i % clients.length]!.id,
        templateId: template.id,
        responsibleId: admin.id,
        status,
        value: 1000 + (i % 50) * 250,
        object: `Prestação de serviços sintética nº ${i + 1}`,
        startDate: new Date('2026-01-01T00:00:00Z'),
        endDate: status === 'ATIVO' ? new Date(Date.UTC(2027, i % 12, 1 + (i % 27))) : null,
      };
    }),
  });
  const contracts = await prisma.contract.findMany({ where: { officeId: office.id }, select: { id: true, status: true } });

  await prisma.contractVersion.createMany({
    data: contracts.map((c) => ({ contractId: c.id, versionNumber: 1, content: 'Texto sintético da versão 1.', authorId: admin.id })),
  });

  const billable = contracts.filter((c) => c.status === 'ATIVO' || c.status === 'ASSINADO');
  const payments = billable.flatMap((c, i) =>
    [1, 2, 3].map((n) => {
      const paid = (i + n) % 3 === 0;
      return {
        officeId: office.id,
        contractId: c.id,
        installmentNumber: n,
        installmentTotal: 3,
        value: 500 + (i % 20) * 50,
        dueDate: new Date(Date.UTC(2026, 10 + n, 5 + (i % 20))),
        status: paid ? ('PAID' as const) : ('PENDING' as const),
        ...(paid ? { method: 'PIX' as const, paidAt: new Date(Date.UTC(2026, 10 + n, 4)) } : {}),
      };
    }),
  );
  await prisma.payment.createMany({ data: payments });

  console.log(JSON.stringify({ office: 1, users: 1, clients: CLIENTS, contracts: CONTRACTS, payments: payments.length, seconds: (Date.now() - started) / 1000 }));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
