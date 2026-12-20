# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). O histórico anterior à auditoria de engenharia abaixo não foi reconstruído; o projeto ainda não publica versões numeradas.

## [Não lançado] — Auditoria de maturidade de engenharia (dezembro de 2026)

Objetivo: transformar a implementação existente em evidências verificáveis de isolamento, integridade, desempenho e operação. Nenhuma funcionalidade de negócio foi adicionada.

### Adicionado

- **Testes de isolamento multi-tenant** (`backend/tests/integration/tenant-isolation.test.ts`): 80 testes, com 71 ataques do escritório B contra o A, controles positivos e teste de completude de rotas. Matriz em `docs/testes-isolamento-multitenant.md`.
- **Testes de integridade** (`contract-lifecycle`, `payment-integrity`, `signature-integrity`, `client-integrity`): matriz completa de transições (72 pares), repetição, concorrência, leitura obsoleta determinística e falha injetada no meio da transação. Documentação em `docs/testes-integridade-transacional.md`.
- **Testes de carga locais** (`backend/load/`, `npm run load:seed` e `npm run load:run`): sem dependências, restritos a loopback e a banco `_load`. Linha de base em `docs/testes-de-carga.md`.
- Documentação de operação: `docs/operacao-banco-e-migrations.md` (backup, restore, verificação, migrations), `docs/operacao-recuperacao.md` (health checks, cron, rollback de aplicação × banco) e `backend/scripts/ops/row-counts.sql`.
- Roteiros: `docs/demonstracao.md` e `docs/piloto.md` (modelo, sem participantes nem resultados).

### Corrigido

- **Contratos:** mudanças de status concorrentes podiam terminar em transição ilegal (`CANCELADO → ASSINADO`), e uma edição tardia gravava versão em contrato já enviado. Agora a operação é condicional e quem perde recebe 409.
- **Pagamentos:** registros simultâneos da mesma parcela eram todos aceitos (5 × 200, auditoria duplicada); a baixa de outra operação era sobrescrita e uma parcela já paga podia ser editada. Agora a baixa e a edição são condicionais ao status pendente (409 para as demais).
- **Aceite eletrônico:** gerações simultâneas de link deixavam mais de um link ativo, e era possível criar link para contrato já cancelado. A geração e o aceite agora travam a linha do contrato na mesma ordem (sem deadlock).
- **Erros do banco:** violação de índice único em corrida respondia 500; agora responde 409.
- `backend/docker-compose.yml`: o comando de start apontava para `dist/server.js`, que não existe (o build gera `dist/src/server.js`).
- Documentação desatualizada: README do backend (workflows, secrets, `npm start`, migrations, módulos), README principal (senha fixa do seed que não existe no código) e comentário do `.env.example` (workflow `alerts-cron.yml` inexistente).

### Alterado

- Os testes de integração passam a recusar rodar em banco cujo nome não termine em `_test` (`helpers/db.ts`). Antes, uma `DATABASE_URL` apontando para outro banco seria apagada pelos testes.
- `backend/tsconfig.json` inclui `load/**/*.ts` no typecheck. `.gitignore` ignora `*.dump`, `*.sql.gz` e `backend/load/results/`.
- Dois testes unitários de aceite (`contract-signature-push`, `contract-signature-tracking`) tiveram o fake de transação ampliado com `$queryRaw`, por causa do novo lock. Nenhuma asserção foi alterada ou removida.

### Validação (executada em ambiente de desenvolvimento do auditor, PostgreSQL 16)

| Verificação | Resultado |
|---|---|
| Typecheck do backend e do frontend | sem erros |
| Build do backend e do frontend | ok |
| Testes unitários do backend | 413 de 413 |
| Integração pré-existente (sem `seed.test.ts`) | 155 de 155 |
| Integração nova (isolamento e integridade) | 202 de 202 |

### Pendente / não validado

- `seed.test.ts` e os testes E2E (Playwright) **não foram executados** no ambiente da auditoria (binários do Prisma e navegadores não podiam ser baixados). Rode-os no seu ambiente e na CI.
- A execução usou o driver `pg` do Prisma em vez do motor nativo, apenas no ambiente da auditoria.
- Testes de carga: uma execução de referência, em máquina de 1 vCPU; não representam produção.
- Backup/restore: validado em PostgreSQL local, nunca contra o banco de produção.
- Alertas de pagamento e de link de assinatura não têm workflow que os agende (só a renovação).
- Um erro em um item dos jobs interrompe o lote.
- Seed com domínios de aparência real e o primeiro nome do autor no administrador de demonstração; credencial da demo pública não documentada.
- Piloto com usuários reais **não realizado**.
