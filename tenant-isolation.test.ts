import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app';
import { prisma } from '../../src/shared/database/prisma';
import { generatePublicToken, hashPublicToken } from '../../src/shared/security/token';
import { getStorage } from '../../src/shared/storage';
import { createFixtureContract, createFixtureUser, resetDatabase } from './helpers/db';

/**
 * ISOLAMENTO MULTI-TENANT — testes NEGATIVOS via HTTP (app.inject), sem depender da interface.
 *
 * Modelo: dois escritórios independentes (A = vítima, B = atacante), cada um com ADMIN, LAWYER e
 * ASSISTANT. O atacante usa uma sessão VÁLIDA do próprio escritório e tenta alcançar, por ID/filtro/
 * corpo forjado, recursos do escritório A.
 *
 * Cada tentativa verifica, em conjunto:
 *   1. o status HTTP já adotado pelo projeto (404 para recurso de outro tenant; 200 com lista vazia
 *      para listagens filtradas por valor de outro tenant; 403/401 quando a barreira é o papel/sessão);
 *   2. que a resposta não contém nenhum dado do escritório A (marcador, IDs, e-mails);
 *   3. que o BANCO INTEIRO ficou idêntico (snapshot de todas as tabelas antes × depois, inclusive
 *      `updatedAt`) — ou seja, nenhuma alteração indevida foi persistida, nem mesmo um UPDATE vazio.
 *
 * Matriz de cobertura: docs/testes-isolamento-multitenant.md. Um teste de completude (último bloco)
 * falha se surgir uma rota registrada que não esteja na matriz.
 */

const MARK = 'SIGILO-A';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');

type LightMyRequestResponse = Awaited<ReturnType<FastifyInstance['inject']>>;
type Actor = 'adminB' | 'lawyerB' | 'assistantB' | 'forgedUserBinOfficeA' | 'forgedUserAinOfficeB';
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

interface Req {
  method: Method;
  url: string;
  payload?: unknown;
  rawPayload?: Buffer;
  headers?: Record<string, string>;
}

interface Account {
  userId: string;
  officeId: string;
  email: string;
  password: string;
}

interface World {
  a: {
    clientId: string;
    templateId: string;
    draftId: string;
    sentId: string;
    activeId: string;
    reviewId: string;
    pendingPaymentId: string;
    paidPaymentId: string;
    documentId: string;
    storageKey: string;
    notificationId: string;
    signatureId: string;
  };
  b: { clientId: string; templateId: string; draftId: string };
}

interface Attempt {
  /** Chave da matriz: "MÉTODO /caminho/:param" exatamente como registrado no Fastify. */
  route: string;
  title: string;
  actor?: Actor;
  /** Prepara o escritório do ATACANTE antes do snapshot (ex.: habilitar um recurso que o service exige). */
  setup?: () => Promise<void>;
  /** A rota NÃO existe de propósito (ex.: não há exclusão de contrato); o teste garante que continue assim. */
  unregistered?: boolean;
  req: (w: World) => Req;
  status: number;
  check?: (res: LightMyRequestResponse, w: World) => void;
}

let app: FastifyInstance;
const registeredRoutes = new Set<string>();
const acc = {} as Record<'adminA' | 'lawyerA' | 'assistantA' | 'adminB' | 'lawyerB' | 'assistantB', Account>;
const tokens = {} as Record<Actor | 'adminA', string>;

// --- helpers -------------------------------------------------------------------------------------

const get = (url: string): Req => ({ method: 'GET', url });
const del = (url: string): Req => ({ method: 'DELETE', url });
const post = (url: string, payload?: unknown): Req => ({ method: 'POST', url, payload });
const patch = (url: string, payload: unknown): Req => ({ method: 'PATCH', url, payload });

/** Monta multipart/form-data (app.inject não tem FormData). */
function multipart(fields: Record<string, string>, file: { name: string; type: string; content: Buffer }) {
  const boundary = '----lextenant' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
    file.content,
    Buffer.from('\r\n'),
    Buffer.from(`--${boundary}--\r\n`),
  );
  return { payload: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function login(account: Account): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: account.email, password: account.password } });
  expect(res.statusCode).toBe(200);
  return res.json().accessToken as string;
}

function send(actor: Actor | 'adminA', req: Req): Promise<LightMyRequestResponse> {
  return app.inject({
    method: req.method,
    url: req.url,
    headers: { authorization: `Bearer ${tokens[actor]}`, ...(req.headers ?? {}) },
    ...(req.rawPayload ? { payload: req.rawPayload } : req.payload !== undefined ? { payload: req.payload as object } : {}),
  });
}

/** Foto de TODAS as tabelas relevantes (ordenadas por id), normalizada via JSON (Decimal/Date/BigInt). */
async function snapshot(): Promise<Record<string, unknown>> {
  const byId = { orderBy: { id: 'asc' as const } };
  const entries: [string, Promise<unknown[]>][] = [
    ['office', prisma.office.findMany(byId)],
    ['user', prisma.user.findMany(byId)],
    ['client', prisma.client.findMany(byId)],
    ['contractTemplate', prisma.contractTemplate.findMany(byId)],
    ['contract', prisma.contract.findMany(byId)],
    ['contractVersion', prisma.contractVersion.findMany(byId)],
    ['contractPublicSignature', prisma.contractPublicSignature.findMany(byId)],
    ['signatureLinkAlert', prisma.signatureLinkAlert.findMany(byId)],
    ['document', prisma.document.findMany(byId)],
    ['payment', prisma.payment.findMany(byId)],
    ['paymentAlertEvent', prisma.paymentAlertEvent.findMany(byId)],
    ['notification', prisma.notification.findMany(byId)],
    ['pushSubscription', prisma.pushSubscription.findMany(byId)],
    ['userNotificationPreference', prisma.userNotificationPreference.findMany(byId)],
    ['emailDelivery', prisma.emailDelivery.findMany(byId)],
    ['userTwoFactor', prisma.userTwoFactor.findMany(byId)],
    ['userBackupCode', prisma.userBackupCode.findMany(byId)],
    ['auditLog', prisma.auditLog.findMany(byId)],
  ];
  const rows = await Promise.all(entries.map(([, query]) => query));
  const result: Record<string, unknown> = {};
  entries.forEach(([name], index) => {
    result[name] = rows[index];
  });
  return JSON.parse(JSON.stringify(result, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));
}

/** Zera os dados de negócio (mantém escritórios/usuários, que custam um hash bcrypt cada). */
async function clearBusinessData(): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "audit_logs", "notifications", "payments", "documents", "contract_public_signatures", "contract_versions", "contracts", "contract_templates", "clients" RESTART IDENTITY CASCADE',
  );
}

async function setApproval(officeId: string, enabled: boolean): Promise<void> {
  await prisma.office.update({ where: { id: officeId }, data: { requireInternalApproval: enabled } });
}

/** Cria, do zero, o "mundo" do escritório A (alvo) e um mínimo do B (atacante). */
async function seedWorld(): Promise<World> {
  await clearBusinessData();
  await setApproval(acc.adminA.officeId, false);
  await setApproval(acc.adminB.officeId, false);
  const sfx = randomUUID().slice(0, 8);
  const officeA = acc.adminA.officeId;
  const userA = acc.adminA.userId;
  const officeB = acc.adminB.officeId;
  const userB = acc.adminB.userId;

  const clientA = await prisma.client.create({
    data: { officeId: officeA, type: 'PF', name: `Cliente ${MARK}`, document: `A${sfx}00000`, email: `cliente-${sfx}@sigilo-a.example.com` },
  });
  const templateA = await prisma.contractTemplate.create({
    data: { officeId: officeA, name: `Modelo ${MARK}`, content: `Contrato confidencial ${MARK} entre {{advogado.escritorio}} e {{cliente.nome}}.` },
  });
  const common = { clientId: clientA.id, templateId: templateA.id, object: `Objeto confidencial ${MARK}` };
  const draft = await createFixtureContract(officeA, userA, { ...common, status: 'RASCUNHO' });
  const sent = await createFixtureContract(officeA, userA, { ...common, status: 'ENVIADO' });
  const active = await createFixtureContract(officeA, userA, { ...common, status: 'ATIVO', endDate: new Date('2030-12-31T00:00:00Z') });
  const review = await createFixtureContract(officeA, userA, { ...common, status: 'PRONTO_ENVIO' });

  const due = new Date('2030-06-10T00:00:00Z');
  const pending = await prisma.payment.create({
    data: { officeId: officeA, contractId: active.id, installmentNumber: 1, installmentTotal: 2, value: 1234.56, dueDate: due, notes: `Parcela ${MARK}` },
  });
  const paid = await prisma.payment.create({
    data: { officeId: officeA, contractId: active.id, installmentNumber: 2, installmentTotal: 2, value: 1234.56, dueDate: due, status: 'PAID', method: 'PIX', paidAt: new Date('2030-06-09T12:00:00Z') },
  });

  const stored = await getStorage().save({ officeId: officeA, fileName: 'procuracao.pdf', contentType: 'application/pdf', body: PDF });
  const document = await prisma.document.create({
    data: {
      officeId: officeA,
      contractId: draft.id,
      uploadedById: userA,
      fileName: `Procuração ${MARK}.pdf`,
      fileType: 'PDF',
      mimeType: 'application/pdf',
      sizeBytes: stored.sizeBytes,
      category: 'PROCURACAO',
      storagePath: stored.key,
    },
  });

  const notification = await prisma.notification.create({
    data: { officeId: officeA, userId: userA, title: `Notificação ${MARK}`, description: `Descrição ${MARK}` },
  });
  await prisma.auditLog.create({
    data: { officeId: officeA, actorId: userA, action: 'criou', entityType: 'Contract', entityId: draft.id, entityLabel: `Contrato ${MARK}` },
  });
  const signature = await prisma.contractPublicSignature.create({
    data: {
      officeId: officeA,
      contractId: sent.id,
      contractVersionId: sent.versionId,
      createdById: userA,
      tokenHash: hashPublicToken(generatePublicToken()),
      expiresAt: new Date(Date.now() + 72 * 3_600_000),
    },
  });

  const clientB = await prisma.client.create({
    data: { officeId: officeB, type: 'PF', name: 'Cliente do atacante B', document: `B${sfx}00000`, email: `cliente-${sfx}@b.example.com` },
  });
  const templateB = await prisma.contractTemplate.create({
    data: { officeId: officeB, name: 'Modelo do atacante B', content: 'Contrato B entre {{advogado.escritorio}} e {{cliente.nome}}.' },
  });
  const draftB = await createFixtureContract(officeB, userB, {
    clientId: clientB.id,
    templateId: templateB.id,
    object: 'Objeto do atacante B',
    status: 'RASCUNHO',
  });

  return {
    a: {
      clientId: clientA.id,
      templateId: templateA.id,
      draftId: draft.id,
      sentId: sent.id,
      activeId: active.id,
      reviewId: review.id,
      pendingPaymentId: pending.id,
      paidPaymentId: paid.id,
      documentId: document.id,
      storageKey: stored.key,
      notificationId: notification.id,
      signatureId: signature.id,
    },
    b: { clientId: clientB.id, templateId: templateB.id, draftId: draftB.id },
  };
}

/** Strings que NUNCA podem aparecer numa resposta do escritório B (exceto as que o próprio atacante enviou). */
function secretsOf(w: World): string[] {
  return [
    MARK,
    acc.adminA.officeId,
    acc.adminA.userId,
    acc.lawyerA.userId,
    acc.assistantA.userId,
    acc.adminA.email,
    acc.lawyerA.email,
    acc.assistantA.email,
    ...Object.values(w.a),
  ];
}

function expectNoLeak(body: string, w: World, req: Req): void {
  const supplied = `${req.url} ${JSON.stringify(req.payload ?? '')}`;
  for (const secret of secretsOf(w)) {
    if (supplied.includes(secret)) continue; // eco do que o próprio atacante enviou não é vazamento
    expect(body, `a resposta vazou "${secret}" do escritório A`).not.toContain(secret);
  }
}

const emptyList = (res: LightMyRequestResponse) => {
  const json = res.json();
  expect(json.data).toEqual([]);
  expect(json.pagination?.total ?? json.total ?? 0).toBe(0);
};

// --- a matriz de ataques (B contra A) -----------------------------------------------------------

const ATTEMPTS: Attempt[] = [
  // ===== A. Contratos =====
  { route: 'GET /contracts/:id', title: 'A · lê contrato de outro escritório', req: (w) => get(`/contracts/${w.a.sentId}`), status: 404 },
  { route: 'GET /contracts/:id/versions', title: 'A · lê o histórico de versões de contrato alheio', req: (w) => get(`/contracts/${w.a.sentId}/versions`), status: 404 },
  { route: 'PATCH /contracts/:id', title: 'A · edita rascunho de outro escritório', req: (w) => patch(`/contracts/${w.a.draftId}`, { object: 'Objeto adulterado pelo escritório B' }), status: 404 },
  { route: 'PATCH /contracts/:id/status', title: 'A · cancela contrato de outro escritório (ENVIADO → cancelado)', req: (w) => patch(`/contracts/${w.a.sentId}/status`, { status: 'cancelado' }), status: 404 },
  { route: 'PATCH /contracts/:id/status', title: 'A · marca contrato alheio como assinado (ENVIADO → assinado)', req: (w) => patch(`/contracts/${w.a.sentId}/status`, { status: 'assinado' }), status: 404 },
  { route: 'PATCH /contracts/:id/status', title: 'A · encerra contrato ativo alheio (ATIVO → encerrado)', req: (w) => patch(`/contracts/${w.a.activeId}/status`, { status: 'encerrado' }), status: 404 },
  { route: 'POST /contracts/:id/renew', title: 'A · renova contrato alheio com reajuste', req: (w) => post(`/contracts/${w.a.activeId}/renew`, { newEndDate: '2031-12-31', adjustmentPercent: 10 }), status: 404 },
  { route: 'POST /contracts/:id/submit-review', title: 'A · envia contrato alheio para revisão (com aprovação interna habilitada no escritório B)', setup: () => setApproval(acc.adminB.officeId, true), req: (w) => post(`/contracts/${w.a.draftId}/submit-review`), status: 404 },
  { route: 'POST /contracts/:id/approve', title: 'A · aprova contrato alheio em revisão', req: (w) => post(`/contracts/${w.a.reviewId}/approve`), status: 404 },
  { route: 'POST /contracts/:id/reject', title: 'A · devolve contrato alheio em revisão', req: (w) => post(`/contracts/${w.a.reviewId}/reject`, { reason: 'devolvido pelo escritório B' }), status: 404 },
  { route: 'POST /contracts/:id/pdf', title: 'A · gera PDF de contrato alheio', req: (w) => post(`/contracts/${w.a.draftId}/pdf`), status: 404 },
  { route: 'POST /contracts/:id/signature-links', title: 'A · gera link de aceite para contrato alheio', req: (w) => post(`/contracts/${w.a.sentId}/signature-links`), status: 404 },
  { route: 'GET /contracts/:id/signatures', title: 'A · lê histórico de aceites (IP, hash) de contrato alheio', req: (w) => get(`/contracts/${w.a.sentId}/signatures`), status: 404 },
  { route: 'GET /contracts/:id/signed-pdf', title: 'A · baixa o PDF assinado de contrato alheio', req: (w) => get(`/contracts/${w.a.sentId}/signed-pdf`), status: 404 },
  { route: 'DELETE /contracts/:id', unregistered: true, title: 'A · não existe rota de exclusão de contrato (cancelar é por status)', req: (w) => del(`/contracts/${w.a.draftId}`), status: 404 },
  { route: 'GET /contracts', title: 'A · filtro por clientId de outro escritório → lista vazia', req: (w) => get(`/contracts?clientId=${w.a.clientId}`), status: 200, check: emptyList },
  { route: 'GET /contracts', title: 'A · busca textual pelo conteúdo de outro escritório → lista vazia', req: () => get(`/contracts?search=${MARK}`), status: 200, check: emptyList },
  { route: 'GET /contracts', title: 'A · officeId na query não muda o tenant → só vê o próprio contrato', req: () => get(`/contracts?officeId=${acc.adminA.officeId}`), status: 200, check: (res, w) => expect(res.json().data.map((c: { id: string }) => c.id)).toEqual([w.b.draftId]) },
  { route: 'POST /contracts', title: 'A · cria contrato com CLIENTE de outro escritório', req: (w) => post('/contracts', { clientId: w.a.clientId, templateId: w.b.templateId, value: 100, object: 'Contrato de teste', startDate: '2026-01-01' }), status: 404 },
  { route: 'POST /contracts', title: 'E · cria contrato usando MODELO de outro escritório', req: (w) => post('/contracts', { clientId: w.b.clientId, templateId: w.a.templateId, value: 100, object: 'Contrato de teste', startDate: '2026-01-01' }), status: 404 },
  { route: 'PATCH /contracts/:id', title: 'E · troca o modelo do PRÓPRIO rascunho por modelo de outro escritório', req: (w) => patch(`/contracts/${w.b.draftId}`, { templateId: w.a.templateId }), status: 404 },
  { route: 'PATCH /contracts/:id', title: 'A · troca o cliente do PRÓPRIO rascunho por cliente de outro escritório', req: (w) => patch(`/contracts/${w.b.draftId}`, { clientId: w.a.clientId }), status: 404 },

  // ===== B. Clientes =====
  { route: 'GET /clients/:id', title: 'B · lê cliente de outro escritório', req: (w) => get(`/clients/${w.a.clientId}`), status: 404 },
  { route: 'PATCH /clients/:id', title: 'B · edita cliente de outro escritório', req: (w) => patch(`/clients/${w.a.clientId}`, { name: 'Cliente adulterado' }), status: 404 },
  { route: 'PATCH /clients/:id', title: 'B · inativa cliente de outro escritório', req: (w) => patch(`/clients/${w.a.clientId}`, { status: 'inativo' }), status: 404 },
  { route: 'DELETE /clients/:id', title: 'B · exclui cliente de outro escritório', req: (w) => del(`/clients/${w.a.clientId}`), status: 404 },
  { route: 'GET /clients', title: 'B · busca pelo nome de cliente de outro escritório → lista vazia', req: () => get(`/clients?search=${MARK}`), status: 200, check: emptyList },

  // ===== C. Documentos =====
  { route: 'GET /documents', title: 'C · lista documentos filtrando por contractId de outro escritório → vazia', req: (w) => get(`/documents?contractId=${w.a.draftId}`), status: 200, check: emptyList },
  { route: 'GET /documents', title: 'C · lista documentos filtrando por clientId de outro escritório → vazia', req: (w) => get(`/documents?clientId=${w.a.clientId}`), status: 200, check: emptyList },
  { route: 'GET /documents', title: 'C · busca pelo nome de arquivo de outro escritório → vazia', req: () => get(`/documents?search=${MARK}`), status: 200, check: emptyList },
  { route: 'GET /documents/:id', title: 'C · lê metadados de documento de outro escritório', req: (w) => get(`/documents/${w.a.documentId}`), status: 404 },
  { route: 'GET /documents/:id/download', title: 'C · baixa documento de outro escritório', req: (w) => get(`/documents/${w.a.documentId}/download`), status: 404 },
  { route: 'GET /documents/:id/download', title: 'C · usa a chave do storage de outro escritório como id → 400 (não é uuid)', req: (w) => get(`/documents/${encodeURIComponent(w.a.storageKey)}/download`), status: 400 },
  { route: 'GET /documents/:id/download', title: 'C · tenta path traversal no id → 400', req: () => get('/documents/..%2F..%2Fetc%2Fpasswd/download'), status: 400 },
  { route: 'DELETE /documents/:id', title: 'C · exclui documento de outro escritório', req: (w) => del(`/documents/${w.a.documentId}`), status: 404 },
  {
    route: 'POST /documents',
    title: 'C · anexa documento a contrato de outro escritório',
    req: (w) => {
      const { payload, contentType } = multipart({ contractId: w.a.draftId }, { name: 'intruso.pdf', type: 'application/pdf', content: PDF });
      return { method: 'POST', url: '/documents', rawPayload: payload, headers: { 'content-type': contentType } };
    },
    status: 404,
  },

  // ===== D. Pagamentos =====
  { route: 'GET /payments/:id', title: 'D · consulta parcela de contrato de outro escritório', req: (w) => get(`/payments/${w.a.pendingPaymentId}`), status: 404 },
  { route: 'PATCH /payments/:id', title: 'D · altera valor de parcela de outro escritório', req: (w) => patch(`/payments/${w.a.pendingPaymentId}`, { value: 1 }), status: 404 },
  { route: 'POST /payments/:id/register', title: 'D · registra recebimento em parcela pendente de outro escritório', req: (w) => post(`/payments/${w.a.pendingPaymentId}/register`, { method: 'PIX' }), status: 404 },
  { route: 'POST /payments/:id/register', title: 'D · parcela JÁ PAGA de outro escritório responde 404 (não 409: não revela o estado)', req: (w) => post(`/payments/${w.a.paidPaymentId}/register`, { method: 'PIX' }), status: 404 },
  { route: 'GET /payments', title: 'D · lista parcelas filtrando por contractId de outro escritório → vazia', req: (w) => get(`/payments?contractId=${w.a.activeId}`), status: 200, check: emptyList },
  { route: 'GET /payments', title: 'D · lista parcelas filtrando por clientId de outro escritório → vazia', req: (w) => get(`/payments?clientId=${w.a.clientId}`), status: 200, check: emptyList },
  { route: 'POST /payments', title: 'D · cria parcela em contrato de outro escritório', req: (w) => post('/payments', { contractId: w.a.activeId, installmentNumber: 1, installmentTotal: 1, value: 50, dueDate: '2030-01-01' }), status: 404 },
  { route: 'POST /payments/installments/preview', title: 'D · prévia de parcelamento de contrato de outro escritório', req: (w) => post('/payments/installments/preview', { contractId: w.a.activeId, totalValue: 100, installmentCount: 2, firstDueDate: '2030-01-10' }), status: 404 },
  { route: 'POST /payments/installments/generate', title: 'D · gera parcelas em contrato de outro escritório', req: (w) => post('/payments/installments/generate', { contractId: w.a.activeId, totalValue: 100, installmentCount: 2, firstDueDate: '2030-01-10' }), status: 404 },
  { route: 'GET /payments/summary', title: 'D · indicadores financeiros não somam parcelas de outro escritório', req: () => get('/payments/summary'), status: 200, check: (res) => expect(res.json()).toEqual({ totalPaid: 0, totalPending: 0, totalOverdue: 0, receivableNext30Days: 0 }) },
  { route: 'DELETE /payments/:id', unregistered: true, title: 'D · não existe rota de exclusão de parcela', req: (w) => del(`/payments/${w.a.pendingPaymentId}`), status: 404 },

  // ===== E. Modelos =====
  { route: 'GET /contract-templates', title: 'E · busca pelo nome de modelo de outro escritório → lista vazia', req: () => get(`/contract-templates?search=${MARK}`), status: 200, check: emptyList },
  { route: 'GET /contract-templates/:id', title: 'E · lê modelo de outro escritório', req: (w) => get(`/contract-templates/${w.a.templateId}`), status: 404 },
  { route: 'PATCH /contract-templates/:id', title: 'E · edita o texto jurídico de modelo de outro escritório', req: (w) => patch(`/contract-templates/${w.a.templateId}`, { content: 'Cláusula adulterada' }), status: 404 },
  { route: 'PATCH /contract-templates/:id', title: 'E · desativa modelo de outro escritório', req: (w) => patch(`/contract-templates/${w.a.templateId}`, { status: 'rascunho' }), status: 404 },
  { route: 'DELETE /contract-templates/:id', title: 'E · exclui modelo de outro escritório', req: (w) => del(`/contract-templates/${w.a.templateId}`), status: 404 },

  // ===== F. Usuários, escritório e dados administrativos =====
  { route: 'GET /users', title: 'F · ADMIN lista só usuários do próprio escritório (busca pelo nome do outro → vazia)', req: () => get(`/users?search=${MARK}`), status: 200, check: emptyList },
  { route: 'GET /users/:id', title: 'F · ADMIN lê usuário de outro escritório', req: (w) => get(`/users/${acc.adminA.userId}?w=${w.b.clientId}`), status: 404 },
  { route: 'PATCH /users/:id/role', title: 'F · ADMIN promove/rebaixa usuário de outro escritório', req: () => patch(`/users/${acc.lawyerA.userId}/role`, { role: 'ADMIN' }), status: 404 },
  { route: 'PATCH /users/:id/status', title: 'F · ADMIN desativa usuário de outro escritório', req: () => patch(`/users/${acc.adminA.userId}/status`, { status: 'INACTIVE' }), status: 404 },
  { route: 'POST /users', title: 'F · ADMIN cria usuário forjando officeId de outro escritório → 400', req: () => post('/users', { name: 'Intruso', email: `intruso-${randomUUID().slice(0, 6)}@b.example.com`, role: 'ADMIN', officeId: acc.adminA.officeId }), status: 400 },
  { route: 'PATCH /users/:id/role', title: 'F · LAWYER do outro escritório tenta alterar papéis → 403', actor: 'lawyerB', req: () => patch(`/users/${acc.assistantA.userId}/role`, { role: 'ADMIN' }), status: 403 },
  { route: 'PATCH /users/:id/status', title: 'F · ASSISTANT do outro escritório tenta desativar usuário → 403', actor: 'assistantB', req: () => patch(`/users/${acc.adminA.userId}/status`, { status: 'INACTIVE' }), status: 403 },
  { route: 'GET /users', title: 'F · ASSISTANT não lista usuários → 403', actor: 'assistantB', req: () => get('/users'), status: 403 },
  { route: 'GET /users/:id', title: 'F · LAWYER não lê usuário (nem de outro escritório) → 403', actor: 'lawyerB', req: () => get(`/users/${acc.adminA.userId}`), status: 403 },
  { route: 'PATCH /offices/me', title: 'F · LAWYER não edita configurações do escritório → 403', actor: 'lawyerB', req: () => patch('/offices/me', { name: 'Escritório adulterado', requireInternalApproval: true }), status: 403 },
  { route: 'GET /offices/me', title: 'F · devolve os dados do PRÓPRIO escritório, sem os do outro', req: () => get('/offices/me'), status: 200 },
  { route: 'GET /notifications', title: 'F · notificações de outro escritório não aparecem → lista vazia', req: () => get('/notifications'), status: 200, check: emptyList },
  { route: 'PATCH /notifications/:id/read', title: 'F · marca como lida notificação de outro escritório', req: (w) => patch(`/notifications/${w.a.notificationId}/read`, {}), status: 404 },
  { route: 'PATCH /notifications/read-all', title: 'F · "marcar todas como lidas" não atinge notificações de outro escritório', req: () => patch('/notifications/read-all', {}), status: 204 },
  { route: 'GET /audit', title: 'F · auditoria de outro escritório não aparece → lista vazia', req: () => get('/audit'), status: 200, check: emptyList },
  { route: 'GET /audit', title: 'F · auditoria filtrada por entityId de outro escritório → vazia', req: (w) => get(`/audit?entityId=${w.a.draftId}`), status: 200, check: emptyList },
  { route: 'GET /dashboard/summary', title: 'F · dashboard conta só os dados do próprio escritório', req: () => get('/dashboard/summary'), status: 200, check: (res) => expect(res.json().metrics.activeClients).toBe(1) },

  // ===== Sessão: token com tenant divergente do banco =====
  { route: 'GET /contracts/:id', title: 'Sessão · token do usuário B com officeId do escritório A → 401', actor: 'forgedUserBinOfficeA', req: (w) => get(`/contracts/${w.a.sentId}`), status: 401 },
  { route: 'GET /clients/:id', title: 'Sessão · token do usuário A com officeId do escritório B → 401', actor: 'forgedUserAinOfficeB', req: (w) => get(`/clients/${w.a.clientId}`), status: 401 },
];

// Rotas fora da matriz de ataque, cada uma com o motivo (e, quando existe, o teste que a cobre).
const COVERED_ELSEWHERE: Record<string, string> = {
  'POST /clients': "tenant-isolation.test.ts › campos de tenant forjados (CPF/CNPJ homônimo e criação no escritório da sessão)",
  'POST /contract-templates': 'tenant-isolation.test.ts › campos de tenant forjados (POST /contract-templates com officeId forjado)',
  'GET /search/global': 'global-search.test.ts › isola por escritório',
  'GET /dashboard/receivables': "new-features.test.ts › dashboard financeiro e CSV: só dados do próprio escritório",
  'GET /dashboard/receivables/export': "new-features.test.ts › dashboard financeiro e CSV: só dados do próprio escritório",
  'GET /public/signatures/:token': 'public-signature.test.ts › token de outro contrato / inválido / expirado / já utilizado',
  'POST /public/signatures/:token/sign': 'public-signature.test.ts › token de outro contrato assina apenas o próprio contrato',
  'DELETE /notifications/push/subscribe': 'push.test.ts › DELETE remove só a subscription do próprio usuário',
  'POST /notifications/push/subscribe': 'push.test.ts › subscribe salva a subscription do usuário autenticado',
};

const NO_TENANT_DATA: Record<string, string> = {
  'GET /health': 'sem dados de negócio',
  'GET /health/db': 'sem dados de negócio',
  'POST /auth/login': 'credencial própria; sem id de recurso',
  'POST /auth/2fa/verify-login': 'challenge do próprio login; sem id de recurso',
  'GET /auth/me': 'sempre o usuário da sessão',
  'GET /auth/2fa/status': 'sempre o usuário da sessão',
  'POST /auth/2fa/setup': 'sempre o usuário da sessão',
  'POST /auth/2fa/verify-setup': 'sempre o usuário da sessão',
  'POST /auth/2fa/disable': 'sempre o usuário da sessão',
  'GET /users/me': 'sempre o usuário da sessão',
  'PATCH /users/me': 'sempre o usuário da sessão',
  'PATCH /users/me/password': 'sempre o usuário da sessão',
  'GET /users/me/notification-preferences': 'sempre o usuário da sessão',
  'PATCH /users/me/notification-preferences': 'sempre o usuário da sessão',
  'GET /notifications/push/status': 'sempre o usuário da sessão',
  'POST /notifications/push/test': 'envia só para os dispositivos do próprio usuário',
  'POST /internal/jobs/contract-renewal-alerts': 'sem JWT; protegido por CRON_SECRET (internal-jobs.test.ts)',
  'POST /internal/jobs/payment-due-alerts': 'sem JWT; protegido por CRON_SECRET (internal-jobs.test.ts)',
  'POST /internal/jobs/signature-link-alerts': 'sem JWT; protegido por CRON_SECRET (internal-jobs.test.ts)',
};

/**
 * Trava de segurança: esta suíte (e o resetDatabase dos helpers) faz TRUNCATE. Recusa rodar contra um
 * banco cujo nome não termine em "_test" (ex.: DATABASE_URL de desenvolvimento ou de produção no ambiente).
 */
function assertTestDatabase(): void {
  const raw = process.env.DATABASE_URL ?? '';
  let database = '';
  try {
    database = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ''));
  } catch {
    // URL inválida: cai na recusa abaixo
  }
  if (!/_test$/.test(database)) {
    throw new Error(`Recusado: DATABASE_URL aponta para o banco "${database || '(indefinido)'}", e os testes de integração apagam dados. Use um banco terminado em "_test" (ex.: lexcontract_test).`);
  }
}

// --- ciclo de vida --------------------------------------------------------------------------------

let databaseGuardPassed = false;

beforeAll(async () => {
  assertTestDatabase();
  databaseGuardPassed = true;
  app = buildApp();
  // Registra cada rota montada (antes de ready()) para o teste de completude da matriz.
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const url = route.url.length > 1 ? route.url.replace(/\/$/, '') : route.url;
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      registeredRoutes.add(`${method} ${url}`);
    }
  });
  await app.ready();
  await resetDatabase();

  const adminA = await createFixtureUser({ role: 'ADMIN' });
  const adminB = await createFixtureUser({ role: 'ADMIN' });
  acc.adminA = adminA;
  acc.adminB = adminB;
  acc.lawyerA = await createFixtureUser({ role: 'LAWYER', officeId: adminA.officeId });
  acc.assistantA = await createFixtureUser({ role: 'ASSISTANT', officeId: adminA.officeId });
  acc.lawyerB = await createFixtureUser({ role: 'LAWYER', officeId: adminB.officeId });
  acc.assistantB = await createFixtureUser({ role: 'ASSISTANT', officeId: adminB.officeId });

  // Marcador que identifica QUALQUER dado do escritório A numa resposta do B.
  await prisma.office.update({ where: { id: adminA.officeId }, data: { name: `Escritório ${MARK}` } });
  await prisma.user.updateMany({ where: { officeId: adminA.officeId }, data: { name: `Usuário ${MARK}` } });

  tokens.adminA = await login(acc.adminA);
  tokens.adminB = await login(acc.adminB);
  tokens.lawyerB = await login(acc.lawyerB);
  tokens.assistantB = await login(acc.assistantB);
  // Tokens com assinatura VÁLIDA, mas cujo officeId diverge do banco (simula adulteração de claims).
  tokens.forgedUserBinOfficeA = app.jwt.sign({ userId: acc.adminB.userId, officeId: acc.adminA.officeId, role: 'ADMIN' });
  tokens.forgedUserAinOfficeB = app.jwt.sign({ userId: acc.adminA.userId, officeId: acc.adminB.officeId, role: 'ADMIN' });
}, 90_000);

afterAll(async () => {
  // O vitest roda o afterAll mesmo quando o beforeAll falha: só limpa se a trava de banco passou.
  if (databaseGuardPassed) await resetDatabase();
  await app?.close();
  await prisma.$disconnect();
});

// --- os testes -----------------------------------------------------------------------------------

describe('isolamento multi-tenant — o escritório B não alcança nem altera o escritório A', () => {
  for (const attempt of ATTEMPTS) {
    it(`${attempt.route} — ${attempt.title}`, async () => {
      const world = await seedWorld();
      const request = attempt.req(world);
      await attempt.setup?.();
      const before = await snapshot();

      const response = await send(attempt.actor ?? 'adminB', request);

      expect(response.statusCode, response.body).toBe(attempt.status);
      expectNoLeak(response.body, world, request);
      attempt.check?.(response, world);
      expect(await snapshot(), 'o banco foi alterado por uma requisição que deveria ser inofensiva').toEqual(before);
    });
  }
});

describe('isolamento multi-tenant — controles positivos (garantem que os 404 acima são por tenant, não por rota/payload inválidos)', () => {
  it('o escritório dono acessa normalmente os MESMOS recursos que o atacante não alcança', async () => {
    const w = await seedWorld();
    const ok = async (req: Req) => {
      const res = await send('adminA', req);
      expect(res.statusCode, `${req.method} ${req.url}: ${res.body.slice(0, 200)}`).toBe(200);
      return res;
    };

    await ok(get(`/contracts/${w.a.sentId}`));
    await ok(get(`/contracts/${w.a.sentId}/versions`));
    await ok(get(`/contracts/${w.a.sentId}/signatures`));
    await ok(get(`/clients/${w.a.clientId}`));
    await ok(get(`/contract-templates/${w.a.templateId}`));
    await ok(get(`/payments/${w.a.pendingPaymentId}`));
    await ok(get(`/documents/${w.a.documentId}`));
    await ok(get(`/users/${acc.lawyerA.userId}`));
    await ok(get(`/payments?contractId=${w.a.activeId}`));
    await ok(get(`/documents?contractId=${w.a.draftId}`));

    const download = await ok(get(`/documents/${w.a.documentId}/download`));
    expect(download.rawPayload.equals(PDF)).toBe(true);

    const notifications = (await ok(get('/notifications'))).json();
    expect(notifications.data.map((n: { id: string }) => n.id)).toContain(w.a.notificationId);

    const audit = (await ok(get(`/audit?entityId=${w.a.draftId}`))).json();
    expect(audit.data).toHaveLength(1);
  });

  it('cada escritório lista somente os próprios registros, mesmo havendo dados nos dois', async () => {
    const w = await seedWorld();
    const ids = async (url: string, actor: Actor | 'adminA') =>
      ((await send(actor, get(url))).json().data as { id: string }[]).map((item) => item.id).sort();

    expect(await ids('/clients', 'adminB')).toEqual([w.b.clientId]);
    expect(await ids('/contract-templates', 'adminB')).toEqual([w.b.templateId]);
    expect(await ids('/contracts', 'adminB')).toEqual([w.b.draftId]);
    expect(await ids('/clients', 'adminA')).toEqual([w.a.clientId]);
    expect(await ids('/contract-templates', 'adminA')).toEqual([w.a.templateId]);
    expect(await ids('/contracts', 'adminA')).toEqual([w.a.draftId, w.a.sentId, w.a.activeId, w.a.reviewId].sort());
    expect(await ids('/users', 'adminB')).toEqual([acc.adminB.userId, acc.lawyerB.userId, acc.assistantB.userId].sort());
  });

  it('GET /offices/me devolve o escritório da sessão (B), nunca o de A', async () => {
    await seedWorld();
    const res = await send('adminB', get('/offices/me'));
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).toContain(acc.adminB.officeId);
    expect(JSON.stringify(res.json())).not.toContain(acc.adminA.officeId);
  });
});

describe('isolamento multi-tenant — campos de tenant forjados pelo cliente são ignorados (efeito persistido só no escritório da sessão)', () => {
  it('POST /contracts com officeId de outro escritório no corpo cria o contrato NO ESCRITÓRIO DA SESSÃO', async () => {
    const w = await seedWorld();
    const res = await send('adminB', post('/contracts', { clientId: w.b.clientId, templateId: w.b.templateId, value: 100, object: 'Contrato com officeId forjado', startDate: '2026-01-01', officeId: acc.adminA.officeId }));
    expect(res.statusCode, res.body).toBe(201);
    const created = await prisma.contract.findUniqueOrThrow({ where: { id: res.json().contract.id } });
    expect(created.officeId).toBe(acc.adminB.officeId);
    expect(await prisma.contract.count({ where: { officeId: acc.adminA.officeId } })).toBe(4);
  });

  it('POST /payments com officeId forjado cria a parcela NO ESCRITÓRIO DA SESSÃO', async () => {
    const w = await seedWorld();
    const res = await send('adminB', post('/payments', { contractId: w.b.draftId, installmentNumber: 1, installmentTotal: 1, value: 10, dueDate: '2030-01-01', officeId: acc.adminA.officeId }));
    expect(res.statusCode, res.body).toBe(201);
    const created = await prisma.payment.findUniqueOrThrow({ where: { id: res.json().payment.id } });
    expect(created.officeId).toBe(acc.adminB.officeId);
    expect(await prisma.payment.count({ where: { officeId: acc.adminA.officeId } })).toBe(2);
  });

  it('POST /contract-templates com officeId forjado cria o modelo NO ESCRITÓRIO DA SESSÃO', async () => {
    await seedWorld();
    const res = await send('adminB', post('/contract-templates', { name: 'Modelo com officeId forjado', content: 'Texto do modelo', officeId: acc.adminA.officeId }));
    expect(res.statusCode, res.body).toBe(201);
    const created = await prisma.contractTemplate.findUniqueOrThrow({ where: { id: res.json().template.id } });
    expect(created.officeId).toBe(acc.adminB.officeId);
    expect(await prisma.contractTemplate.count({ where: { officeId: acc.adminA.officeId } })).toBe(1);
  });

  it('o mesmo CPF/CNPJ pode existir em dois escritórios, e cadastrar no B não toca o cliente de A', async () => {
    const w = await seedWorld();
    const clientA = await prisma.client.findUniqueOrThrow({ where: { id: w.a.clientId } });
    const res = await send('adminB', post('/clients', { type: 'PF', name: 'Cliente homônimo do B', document: clientA.document, email: 'homonimo@b.example.com' }));
    expect(res.statusCode, res.body).toBe(201);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: res.json().client.id } })).officeId).toBe(acc.adminB.officeId);
    expect(await prisma.client.findUniqueOrThrow({ where: { id: w.a.clientId } })).toEqual(clientA);
  });

  it('PATCH /offices/me do ADMIN de B altera somente o escritório de B', async () => {
    await seedWorld();
    const officeABefore = await prisma.office.findUniqueOrThrow({ where: { id: acc.adminA.officeId } });
    const res = await send('adminB', patch('/offices/me', { name: 'Escritório B renomeado', requireInternalApproval: true }));
    expect(res.statusCode, res.body).toBe(200);
    expect(await prisma.office.findUniqueOrThrow({ where: { id: acc.adminA.officeId } })).toEqual(officeABefore);
    const officeB = await prisma.office.findUniqueOrThrow({ where: { id: acc.adminB.officeId } });
    expect(officeB.name).toBe('Escritório B renomeado');
    expect(officeB.requireInternalApproval).toBe(true);
    await prisma.office.update({ where: { id: acc.adminB.officeId }, data: { name: 'Escritório de Teste', requireInternalApproval: false } });
  });
});

describe('isolamento multi-tenant — completude da matriz', () => {
  it('toda rota registrada na API está na matriz de ataque, em outro teste identificado ou justificada', () => {
    const attacked = new Set(ATTEMPTS.filter((a) => !a.unregistered).map((a) => a.route));
    for (const attempt of ATTEMPTS.filter((a) => a.unregistered)) {
      expect(registeredRoutes.has(attempt.route), `${attempt.route} agora existe: remova "unregistered" e trate-a como rota registrada`).toBe(false);
    }
    const accounted = new Set([...attacked, ...Object.keys(COVERED_ELSEWHERE), ...Object.keys(NO_TENANT_DATA)]);

    const missing = [...registeredRoutes].filter((route) => !accounted.has(route)).sort();
    expect(missing, 'rotas novas sem cobertura de isolamento: inclua em ATTEMPTS ou justifique').toEqual([]);

    // /health é registrado direto em buildApp(), antes do hook onRoute: confirma por app.hasRoute().
    const exists = (route: string) => {
      const [method, url] = route.split(' ') as [Method, string];
      return registeredRoutes.has(route) || app.hasRoute({ method, url });
    };
    const stale = [...accounted].filter((route) => !exists(route)).sort();
    expect(stale, 'entradas da matriz que não correspondem a nenhuma rota registrada').toEqual([]);
  });
});
