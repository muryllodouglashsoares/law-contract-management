import type { Prisma } from '@prisma/client';

import { prisma } from '../../../src/shared/database/prisma';

/**
 * Ferramentas para testar integridade sob falha e sob concorrência, só no BANCO DE TESTE.
 *
 *  - Injeção de falha: um trigger em "audit_logs" lança exceção quando a ação inserida é a configurada.
 *    Como toda operação de negócio grava auditoria NA MESMA transação, isso simula uma falha no meio da
 *    transação e permite verificar que nada foi persistido pela metade.
 *  - Cenário de leitura obsoleta (staleRead): segura o lock de uma linha, deixa a requisição ler o estado
 *    antigo, muda o estado "por fora" e só então libera — reproduz a corrida de forma DETERMINÍSTICA.
 */

export async function installFaultInjection(): Promise<void> {
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "_test_fault" ("failAction" text)');
  await prisma.$executeRawUnsafe('DELETE FROM "_test_fault"');
  await prisma.$executeRawUnsafe('INSERT INTO "_test_fault" ("failAction") VALUES (NULL)');
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION "_test_fail_audit"() RETURNS trigger AS $$
    BEGIN
      IF NEW."action" = (SELECT "failAction" FROM "_test_fault" LIMIT 1) THEN
        RAISE EXCEPTION 'falha injetada pelo teste em audit_logs (%)', NEW."action";
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS "_test_fail_audit_trg" ON "audit_logs"');
  await prisma.$executeRawUnsafe(
    'CREATE TRIGGER "_test_fail_audit_trg" BEFORE INSERT ON "audit_logs" FOR EACH ROW EXECUTE FUNCTION "_test_fail_audit"()',
  );
}

/** A partir daqui, todo INSERT em audit_logs com esta ação falha (e derruba a transação que o contém). */
export async function failAuditAction(action: string): Promise<void> {
  await prisma.$executeRawUnsafe('UPDATE "_test_fault" SET "failAction" = $1', action);
}

export async function clearFault(): Promise<void> {
  await prisma.$executeRawUnsafe('UPDATE "_test_fault" SET "failAction" = NULL');
}

export async function removeFaultInjection(): Promise<void> {
  await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS "_test_fail_audit_trg" ON "audit_logs"');
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS "_test_fail_audit"()');
  await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS "_test_fault"');
}

async function waitForLockWaiter(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`,
    );
    if ((rows[0]?.n ?? 0) >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Reproduz "a requisição leu o estado antigo e, antes de gravar, outra operação mudou o registro":
 *  1. uma transação trava a linha (`table`/`id`) e a mantém;
 *  2. `request()` é disparada e lê o estado antigo (leituras simples não bloqueiam), parando no lock/UPDATE;
 *  3. quando alguém está esperando pelo lock, `mutate()` altera a linha e a transação é confirmada;
 *  4. a requisição continua — e o que ela faz agora é exatamente o que o código faz numa corrida real.
 */
export async function staleRead<T>(opts: {
  table: 'contracts' | 'payments';
  id: string;
  mutate: (tx: Prisma.TransactionClient) => Promise<unknown>;
  request: () => Promise<T>;
}): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const lockedPromise = new Promise<void>((resolve) => {
    locked = resolve;
  });

  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$queryRawUnsafe(`SELECT "id" FROM "${opts.table}" WHERE "id" = $1 FOR UPDATE`, opts.id);
      locked();
      await gate;
      await opts.mutate(tx);
    },
    { timeout: 20_000, maxWait: 10_000 },
  );

  await lockedPromise;
  const pending = opts.request();
  await waitForLockWaiter(3_000);
  release();
  await holder;
  return pending;
}
