# Testes negativos de isolamento multi-tenant

Este documento descreve a suíte [`backend/tests/integration/tenant-isolation.test.ts`](../backend/tests/integration/tenant-isolation.test.ts) e a matriz de cobertura que ela implementa. A tabela da seção 3 é derivada do próprio arquivo de testes; o último teste da suíte falha se uma rota nova for registrada sem entrar na matriz.

## 1. O que a suíte prova

O LexContract isola os dados por escritório (`officeId`). Estes testes verificam esse isolamento **pela API HTTP**, sem passar pela interface:

- **Dois escritórios independentes** (A = alvo, B = atacante), cada um com ADMIN, LAWYER e ASSISTANT.
- O atacante usa **uma sessão válida do próprio escritório** e tenta alcançar recursos de A forjando IDs, filtros, corpo de requisição ou claims do token.
- Cada tentativa verifica, ao mesmo tempo:
  1. **O status HTTP já adotado pelo projeto** (seção 4). Nenhuma regra de negócio foi alterada.
  2. **Ausência de vazamento:** a resposta não contém o marcador `SIGILO-A`, IDs, e-mails nem nomes do escritório A (strings que o próprio atacante enviou na requisição são ignoradas nessa checagem).
  3. **Nenhuma alteração persistida:** um snapshot de todas as tabelas de negócio (inclusive `updatedAt`) é comparado antes e depois. Até um `UPDATE` vazio faria o teste falhar.
- Há **controles positivos**: o escritório dono acessa os mesmos recursos com sucesso, e cada escritório lista somente os próprios registros. Isso garante que os 404 vêm do isolamento por tenant, e não de rota ou payload inválido.
- Há testes de **campos de tenant forjados** (`officeId` no corpo de `POST /contracts`, `/payments`, `/contract-templates`): o registro é criado no escritório da sessão.

## 2. Como executar

Os testes de integração **apagam dados** (`TRUNCATE`). Use sempre um banco dedicado cujo nome termine em `_test`. Todos os testes de integração (via `tests/integration/helpers/db.ts`) recusam rodar contra qualquer outro nome.

```powershell
cd backend
docker compose up -d postgres
docker exec lexcontract-postgres psql -U postgres -c "CREATE DATABASE lexcontract_test"

$env:DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/lexcontract_test?schema=public"
$env:DIRECT_URL   = $env:DATABASE_URL
npx prisma migrate deploy

npx vitest run tests/integration/tenant-isolation.test.ts   # só esta suíte
npm test                                                     # todas as suítes

Remove-Item Env:DATABASE_URL, Env:DIRECT_URL                 # evita reutilizar o banco de teste por engano
```

> **Atenção:** o `vitest.config.ts` usa `DATABASE_URL` do ambiente quando existe. Nunca deixe essa variável apontando para um banco de desenvolvimento ou produção ao rodar `npm test`.

## 3. Matriz de cobertura (atacante B → recursos de A)


### A. Contratos

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `GET /contracts/:id` | lê contrato de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /contracts/:id/versions` | lê o histórico de versões de contrato alheio | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contracts/:id` | edita rascunho de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contracts/:id/status` | cancela contrato de outro escritório (ENVIADO → cancelado) | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contracts/:id/status` | marca contrato alheio como assinado (ENVIADO → assinado) | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contracts/:id/status` | encerra contrato ativo alheio (ATIVO → encerrado) | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /contracts/:id/renew` | renova contrato alheio com reajuste | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /contracts/:id/submit-review` | envia contrato alheio para revisão (com aprovação interna habilitada no escritório B) | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /contracts/:id/approve` | aprova contrato alheio em revisão | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /contracts/:id/reject` | devolve contrato alheio em revisão | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /contracts/:id/pdf` | gera PDF de contrato alheio | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /contracts/:id/signature-links` | gera link de aceite para contrato alheio | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /contracts/:id/signatures` | lê histórico de aceites (IP, hash) de contrato alheio | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /contracts/:id/signed-pdf` | baixa o PDF assinado de contrato alheio | ADMIN de B | 404 (recurso de outro tenant) |
| `DELETE /contracts/:id` | não existe rota de exclusão de contrato (cancelar é por status) | ADMIN de B | 404 (a rota não existe) |
| `GET /contracts` | filtro por clientId de outro escritório → lista vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /contracts` | busca textual pelo conteúdo de outro escritório → lista vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /contracts` | officeId na query não muda o tenant → só vê o próprio contrato | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `POST /contracts` | cria contrato com CLIENTE de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contracts/:id` | troca o cliente do PRÓPRIO rascunho por cliente de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |

### B. Clientes

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `GET /clients/:id` | lê cliente de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /clients/:id` | edita cliente de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /clients/:id` | inativa cliente de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `DELETE /clients/:id` | exclui cliente de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /clients` | busca pelo nome de cliente de outro escritório → lista vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |

### C. Documentos

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `GET /documents` | lista documentos filtrando por contractId de outro escritório → vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /documents` | lista documentos filtrando por clientId de outro escritório → vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /documents` | busca pelo nome de arquivo de outro escritório → vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /documents/:id` | lê metadados de documento de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /documents/:id/download` | baixa documento de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /documents/:id/download` | usa a chave do storage de outro escritório como id → 400 (não é uuid) | ADMIN de B | 400 (validação) |
| `GET /documents/:id/download` | tenta path traversal no id → 400 | ADMIN de B | 400 (validação) |
| `DELETE /documents/:id` | exclui documento de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /documents` | anexa documento a contrato de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |

### D. Pagamentos

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `GET /payments/:id` | consulta parcela de contrato de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /payments/:id` | altera valor de parcela de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /payments/:id/register` | registra recebimento em parcela pendente de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /payments/:id/register` | parcela JÁ PAGA de outro escritório responde 404 (não 409: não revela o estado) | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /payments` | lista parcelas filtrando por contractId de outro escritório → vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /payments` | lista parcelas filtrando por clientId de outro escritório → vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `POST /payments` | cria parcela em contrato de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /payments/installments/preview` | prévia de parcelamento de contrato de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /payments/installments/generate` | gera parcelas em contrato de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /payments/summary` | indicadores financeiros não somam parcelas de outro escritório | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `DELETE /payments/:id` | não existe rota de exclusão de parcela | ADMIN de B | 404 (a rota não existe) |

### E. Modelos de contrato

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `POST /contracts` | cria contrato usando MODELO de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contracts/:id` | troca o modelo do PRÓPRIO rascunho por modelo de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `GET /contract-templates` | busca pelo nome de modelo de outro escritório → lista vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /contract-templates/:id` | lê modelo de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contract-templates/:id` | edita o texto jurídico de modelo de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /contract-templates/:id` | desativa modelo de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `DELETE /contract-templates/:id` | exclui modelo de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |

### F. Usuários, escritório e dados administrativos

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `GET /users` | ADMIN lista só usuários do próprio escritório (busca pelo nome do outro → vazia) | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /users/:id` | ADMIN lê usuário de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /users/:id/role` | ADMIN promove/rebaixa usuário de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /users/:id/status` | ADMIN desativa usuário de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `POST /users` | ADMIN cria usuário forjando officeId de outro escritório → 400 | ADMIN de B | 400 (validação) |
| `PATCH /users/:id/role` | LAWYER do outro escritório tenta alterar papéis → 403 | LAWYER de B | 403 (barreira de papel) |
| `PATCH /users/:id/status` | ASSISTANT do outro escritório tenta desativar usuário → 403 | ASSISTANT de B | 403 (barreira de papel) |
| `GET /users` | ASSISTANT não lista usuários → 403 | ASSISTANT de B | 403 (barreira de papel) |
| `GET /users/:id` | LAWYER não lê usuário (nem de outro escritório) → 403 | LAWYER de B | 403 (barreira de papel) |
| `PATCH /offices/me` | LAWYER não edita configurações do escritório → 403 | LAWYER de B | 403 (barreira de papel) |
| `GET /offices/me` | devolve os dados do PRÓPRIO escritório, sem os do outro | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /notifications` | notificações de outro escritório não aparecem → lista vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `PATCH /notifications/:id/read` | marca como lida notificação de outro escritório | ADMIN de B | 404 (recurso de outro tenant) |
| `PATCH /notifications/read-all` | "marcar todas como lidas" não atinge notificações de outro escritório | ADMIN de B | 204 (sem efeito em A) |
| `GET /audit` | auditoria de outro escritório não aparece → lista vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /audit` | auditoria filtrada por entityId de outro escritório → vazia | ADMIN de B | 200 (lista vazia / só dados próprios) |
| `GET /dashboard/summary` | dashboard conta só os dados do próprio escritório | ADMIN de B | 200 (lista vazia / só dados próprios) |

### Sessão: token com tenant divergente do banco

| Rota | Cenário | Ator | Resposta esperada |
|---|---|---|---|
| `GET /contracts/:id` | token do usuário B com officeId do escritório A → 401 | token forjado (usuário B, officeId A) | 401 (sessão inválida) |
| `GET /clients/:id` | token do usuário A com officeId do escritório B → 401 | token forjado (usuário A, officeId B) | 401 (sessão inválida) |

Total de tentativas na matriz: **71**, todas com verificação de resposta, ausência de vazamento e snapshot do banco.

### Rotas fora da matriz de ataque

Estas rotas não recebem um ID de recurso de outro tenant ou já têm cobertura em outro teste identificado.

| Rota | Motivo / onde está coberta |
|---|---|
| `POST /clients` | tenant-isolation.test.ts › campos de tenant forjados (CPF/CNPJ homônimo e criação no escritório da sessão) |
| `POST /contract-templates` | tenant-isolation.test.ts › campos de tenant forjados (POST /contract-templates com officeId forjado) |
| `GET /search/global` | global-search.test.ts › isola por escritório |
| `GET /dashboard/receivables` | new-features.test.ts › dashboard financeiro e CSV: só dados do próprio escritório |
| `GET /dashboard/receivables/export` | new-features.test.ts › dashboard financeiro e CSV: só dados do próprio escritório |
| `GET /public/signatures/:token` | public-signature.test.ts › token de outro contrato / inválido / expirado / já utilizado |
| `POST /public/signatures/:token/sign` | public-signature.test.ts › token de outro contrato assina apenas o próprio contrato |
| `DELETE /notifications/push/subscribe` | push.test.ts › DELETE remove só a subscription do próprio usuário |
| `POST /notifications/push/subscribe` | push.test.ts › subscribe salva a subscription do usuário autenticado |
| `GET /health` | sem dados de negócio |
| `GET /health/db` | sem dados de negócio |
| `POST /auth/login` | credencial própria; sem id de recurso |
| `POST /auth/2fa/verify-login` | challenge do próprio login; sem id de recurso |
| `GET /auth/me` | sempre o usuário da sessão |
| `GET /auth/2fa/status` | sempre o usuário da sessão |
| `POST /auth/2fa/setup` | sempre o usuário da sessão |
| `POST /auth/2fa/verify-setup` | sempre o usuário da sessão |
| `POST /auth/2fa/disable` | sempre o usuário da sessão |
| `GET /users/me` | sempre o usuário da sessão |
| `PATCH /users/me` | sempre o usuário da sessão |
| `PATCH /users/me/password` | sempre o usuário da sessão |
| `GET /users/me/notification-preferences` | sempre o usuário da sessão |
| `PATCH /users/me/notification-preferences` | sempre o usuário da sessão |
| `GET /notifications/push/status` | sempre o usuário da sessão |
| `POST /notifications/push/test` | envia só para os dispositivos do próprio usuário |
| `POST /internal/jobs/contract-renewal-alerts` | sem JWT; protegido por CRON_SECRET (internal-jobs.test.ts) |
| `POST /internal/jobs/payment-due-alerts` | sem JWT; protegido por CRON_SECRET (internal-jobs.test.ts) |
| `POST /internal/jobs/signature-link-alerts` | sem JWT; protegido por CRON_SECRET (internal-jobs.test.ts) |

## 4. Semântica HTTP preservada

Os testes fixam o comportamento que o projeto já tem; não o alteram.

| Situação | Resposta |
|---|---|
| Recurso de outro escritório acessado por ID | **404**, com a mesma mensagem de um ID inexistente (sem enumeração) |
| Parcela já paga de outro escritório | **404** (não 409: não revela o estado do recurso alheio) |
| Listagem filtrada por valor de outro escritório (`contractId`, `clientId`, busca) | **200 com lista vazia** |
| `officeId` na query ou no corpo | ignorado (o tenant vem sempre da sessão), exceto `POST /users`, que o rejeita com **400** (`strict`) |
| Papel insuficiente (LAWYER/ASSISTANT em rota de ADMIN) | **403**, antes de qualquer consulta ao tenant |
| Token válido com `officeId` divergente do banco | **401** |
| Exclusão de contrato ou de parcela | não existem rotas (**404**); cancelar contrato é uma transição de status |

## 5. Verificação de sensibilidade (mutação manual, 19/12/2026)

Um teste de segurança só tem valor se falhar quando o isolamento quebra. Foi removido `officeId` da consulta em cinco pontos dos services, um por vez, e a suíte foi executada. Os arquivos foram restaurados depois de cada rodada.

| Falha injetada | Testes que falharam |
|---|---|
| `ClientService.getById` sem `officeId` | 4 (GET, 2× PATCH, DELETE de `/clients/:id`) |
| `PaymentService.getById` sem `officeId` | 4 (GET, PATCH, 2× register de `/payments/:id`) |
| `DocumentService.getById` sem `officeId` | 2 (GET e DELETE de `/documents/:id`) |
| `ContractTemplateService.getById` sem `officeId` | 4 (GET, 2× PATCH, DELETE de `/contract-templates/:id`) |
| `PaymentService.create` sem `officeId` no contrato | 1 (`POST /payments`) |

## 6. Limitações

- **O aceite público por link** (`/public/signatures/:token`) não tem `officeId` na rota; o isolamento depende do token. Ele já é coberto por `public-signature.test.ts` e não foi duplicado aqui.
- **Concorrência, repetição e transições inválidas** não fazem parte desta suíte (Etapa 2 da auditoria).
- Os testes de download usam o driver de storage **local**; o driver S3 não é exercitado aqui. O módulo `shared/storage` não foi alterado.
- A suíte prova o comportamento **da API**. Ela não substitui uma revisão de infraestrutura (acesso direto ao banco, bucket, secrets).
- Autorização por papel em `payments`, `documents` e `clients` é intencionalmente aberta a qualquer usuário autenticado do escritório (ver `backend/README.md`); os testes não alteram essa regra.
