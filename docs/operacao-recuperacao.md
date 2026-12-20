# Operação: health checks, tarefas agendadas, rollback e recuperação

Complementa `docs/ci-cd.md` (pipeline e deploy) e `docs/operacao-banco-e-migrations.md` (backup, restore e migrations). Este guia diz **como identificar uma falha e o que fazer**, separando sempre **rollback de aplicação** de **rollback de banco de dados**.

## 1. Health checks

Existem dois endpoints públicos, sem autenticação, que respondem **apenas** `status` (e `database`). Nenhum deles expõe versão, configuração, host, usuário ou mensagem de erro.

| Endpoint | Responde | Indica | Não indica |
|---|---|---|---|
| `GET /health` | `200 {"status":"ok"}` | O processo da API está de pé e atendendo | Nada sobre banco, storage ou jobs |
| `GET /health/db` | `200 {"status":"ok","database":"up"}` ou `503 {"status":"error","database":"down"}` | A API consegue executar `SELECT 1` no PostgreSQL | Migrations em dia, storage de documentos, e-mail, Web Push |

- O detalhe do erro do banco vai **só para o log do servidor** (`Falha no health check do banco de dados`), nunca para a resposta.
- **Render (Health Check):** use `/health`. Uma oscilação do Neon não deve reiniciar a API.
- **Monitor externo:** use `/health/db` para acompanhar o banco. Cold start do Neon pode gerar `503` transitório; avalie falha **sustentada**, não uma única resposta.

**Diagnóstico rápido**

```bat
curl -i https://SUA-API/health
curl -i https://SUA-API/health/db
```

| `/health` | `/health/db` | Interpretação | Ação |
|---|---|---|---|
| sem resposta / timeout | – | API fora do ar ou "dormindo" (plano gratuito do Render demora ~1 min para acordar) | Aguarde; veja os logs e o último deploy no Render |
| 200 | 200 | API e banco ok | O problema é específico de uma rota: procure o erro nos logs (e no Sentry, se configurado: `docs/observabilidade.md`) |
| 200 | 503 | API ok, banco inacessível | Seção 4, "Banco indisponível" |

**Lacunas conhecidas:** não há verificação de storage nem de estado das migrations em nenhum endpoint, e a execução dos jobs agendados não aparece em nenhum health check.

## 2. Tarefas agendadas (cron)

### 2.1 O que está agendado

| Job (endpoint interno) | Agendado por | Situação |
|---|---|---|
| `POST /internal/jobs/contract-renewal-alerts` | `.github/workflows/contract-renewal-cron.yml`, todo dia às 11:00 UTC (08:00 em Brasília) | **Agendado** |
| `POST /internal/jobs/payment-due-alerts` | nenhum workflow do repositório | **Existe no backend, mas nada o chama** |
| `POST /internal/jobs/signature-link-alerts` | nenhum workflow do repositório | **Existe no backend, mas nada o chama** |

Não existe `alerts-cron.yml`: o único workflow agendado é o de renovação. Para que os alertas de pagamento e de link de assinatura rodem, será preciso um workflow equivalente (decisão pendente).

### 2.2 Autenticação

Os jobs não usam o JWT de usuário: usam `Authorization: Bearer <CRON_SECRET>`, comparado em tempo constante. Sem `CRON_SECRET` configurado no backend, as rotas respondem **404** (job desabilitado). Segredo errado responde **401**. Limite de 10 requisições por minuto por rota. A resposta traz **só contagens** (`processed`, `notified`, `skipped`), nunca dados de contrato ou cliente.

### 2.3 Quando o backend está indisponível

O workflow tenta chegar à API com `connect-timeout` de 30 s, `max-time` de 120 s e **3 repetições a cada 15 s** (cobre o "despertar" do Render gratuito). Respostas 4xx (como 401) **não** são repetidas. Se tudo falhar, o job do GitHub termina em **erro**, imprimindo o código HTTP e até 500 bytes do corpo da resposta. Um `200` cujo corpo não tenha `"status":"ok"` (por exemplo, página de manutenção) também é tratado como falha.

### 2.4 Reexecução e idempotência

Reexecutar é **seguro**. A idempotência está no banco, não no workflow:

- Renovação: o alerta é marcado por um `UPDATE` condicional (`renewalAlertForEndDate`); mudar a `endDate` do contrato abre um novo ciclo.
- Alertas de pagamento e de link: eventos únicos por índice `UNIQUE`.

Para reexecutar: GitHub → Actions → *Contract renewal cron* → *Run workflow* (já existe `workflow_dispatch`). O `concurrency` do workflow impede duas execuções simultâneas.

### 2.5 Registro de resultados e diagnóstico de falhas

- **Sucesso:** o workflow escreve `processed=… notified=… skipped=…` no log e no resumo da execução (Actions).
- **Falha:** o próprio log da execução mostra o motivo (curl, HTTP, corpo). O GitHub avisa por e-mail conforme as preferências de notificação do repositório.
- **No servidor**, o resultado do job **não é persistido nem registrado em log**; só há o log de erro quando ele falha.

Para diagnosticar uma execução malsucedida:

1. Abra a execução em Actions e leia a mensagem de erro (`curl exit`, `HTTP`).
2. `HTTP 401`: os secrets `CRON_SECRET` no GitHub e no Render divergem. `HTTP 404`: `CRON_SECRET` ausente no backend. Sem resposta: veja a seção 1.
3. `HTTP 500`: procure o erro nos logs do Render no horário da execução.
4. Corrigida a causa, reexecute manualmente.

### 2.6 Limitações conhecidas (não alteradas nesta etapa)

- Nos jobs, **um erro em um único item interrompe o lote** (e o endpoint responde 500). A reexecução continua de onde parou, porque os itens já processados ficaram marcados, mas um item que falha sempre travaria os seguintes todos os dias. Não há tratamento "pula e registra" por item.
- Não existe histórico persistente das execuções nem alarme se o workflow **deixar de rodar** (em repositórios públicos, o GitHub desativa agendamentos após 60 dias sem atividade no repositório).

## 3. Rollback de aplicação × rollback de banco

São coisas diferentes, e confundi-las causa perda de dados.

| | Rollback de **aplicação** | Rollback de **banco de dados** |
|---|---|---|
| O que volta | O código (imagem/deploy anterior) | O schema e os dados |
| Perde dados? | Não | **Sim**, tudo o que foi gravado depois do ponto de volta |
| Como | Reimplantar o deploy anterior (painel do provedor) ou `git revert` + push | Não há "desfazer migration". Migration corretiva para frente ou restore de backup em banco novo |
| Risco | Baixo, **se** o schema atual ainda servir ao código antigo | Alto |

Consequência prática: o rollback de aplicação só é seguro se as migrations aplicadas forem **compatíveis com a versão anterior** (aditivas: `docs/operacao-banco-e-migrations.md`, seção 4.4).

## 4. Procedimentos de recuperação

### Deploy malsucedido

1. O backend novo executa `migrate deploy` e depois sobe. Se **não ficar saudável**, o Render mantém a versão anterior no ar (`docs/ci-cd.md`). Nesse caso, nada precisa ser revertido: corrija e faça um novo deploy.
2. Se a versão nova subiu mas **tem um bug**:
   - **Aplicação:** reimplante o deploy anterior pelo painel do Render (confirme a disponibilidade dessa opção no seu plano) ou faça `git revert` do commit e envie; o pipeline reimplanta.
   - **Frontend (Cloudflare Pages):** reative o deploy anterior no painel do projeto.
3. Antes de reverter, verifique se a migration deste deploy é **aditiva**. Se não for, o código antigo pode não funcionar com o schema novo: neste caso, prefira corrigir para frente.

### Migration problemática

- **Falhou no startup:** a API nova não sobe e a antiga continua. Siga `docs/operacao-banco-e-migrations.md`, seção 4.3.
- **Aplicou, mas causou problema (lentidão, regra errada):** crie uma migration corretiva. **Não** apague a migration nem escreva `DROP` para "voltar".
- **Aplicou e corrompeu ou apagou dados:** pare as escritas se possível, restaure o último backup em um **banco novo** (seção 1.2 do guia de banco), valide e troque a `DATABASE_URL`/`DIRECT_URL` do Render para ele. Os dados gravados depois do backup são perdidos: documente o intervalo e avise quem usa.

### Banco indisponível

1. Confirme: `/health` 200 e `/health/db` 503.
2. Veja o painel do provedor do banco (status, projeto suspenso, limite de uso, cold start). Neon pode levar alguns segundos para acordar.
3. **Não reinicie a API em sequência**: não ajuda e pode piorar a fila de conexões.
4. Aguarde e revalide. Só considere restore se houver **perda ou corrupção** de dados, não por indisponibilidade.
5. Ao normalizar, rode `curl -i .../health/db` e faça login para confirmar.

### Falha em tarefas agendadas

Siga a seção 2.5. Como os jobs são idempotentes, **reexecutar é o procedimento padrão**. Se a falha vier de um item específico (seção 2.6), é preciso identificar o registro problemático pelos logs do servidor e corrigi-lo antes de reexecutar.

## 5. O que ainda não está comprovado

- Backups automáticos e a janela de restauração do provedor (Neon): **não verificados**.
- Restore executado contra o banco de produção: **nunca feito**; só o ensaio local da seção 1 do guia de banco.
- Reimplantação de um deploy anterior no Render e no Cloudflare Pages: descrita a partir da documentação do fluxo, **não exercitada** nesta auditoria.
- Alarme externo para falha do cron: não existe.
