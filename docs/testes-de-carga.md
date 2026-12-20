# Testes de carga (linha de base)

Avaliação **inicial e conservadora** de desempenho dos endpoints mais relevantes. O objetivo é obter uma linha de base mensurável e reproduzível, não provar capacidade de produção. Nenhuma otimização foi feita: só se propõe otimização quando houver evidência.

## 1. Endpoints escolhidos e por quê

A escolha vem do fluxo de negócio e do código:

| Endpoint | Motivo |
|---|---|
| `POST /auth/login` | Porta de entrada. Custo dominado por `bcrypt` (12 rounds) e protegido por rate limit |
| `GET /contracts` (sem filtro e com filtro + busca) | Tela mais usada; filtros combinam status, texto e paginação |
| `GET /contracts/:id` | Abertura de um contrato (com cliente, versões e responsável) |
| `GET /dashboard/summary` | Primeira tela após o login; executa 14 consultas por requisição |
| `GET /dashboard/receivables` | Painel financeiro paginado |
| `GET /search/global` | Busca em 5 categorias na mesma requisição |
| `GET /payments` e `GET /payments/summary` | Consulta e indicadores financeiros |

Não foram incluídos endpoints de escrita nem o aceite público: gerar carga de escrita em dados sintéticos é possível, mas a prioridade desta etapa são as leituras mais frequentes.

## 2. Segurança do teste

- O executor (`backend/load/run-load.mjs`) **recusa qualquer host que não seja loopback**. Não há opção para contornar. Nunca aponte para produção, Render ou Cloudflare.
- O gerador de dados (`backend/load/seed-load-data.ts`) **recusa rodar** se o banco não terminar em `_load` e apaga os dados de negócio desse banco antes de gerar.
- Os dados são **sintéticos**: 1 escritório, 1 usuário, 200 clientes, 1.000 contratos (7 dos 9 estados) e 1.332 parcelas; e-mails no domínio `.test`.
- Padrões conservadores: 8 conexões simultâneas (2 no login), 3 s de aquecimento e 15 s por cenário. Teto: 32 conexões e 120 s.

## 3. Como reproduzir (Windows, Prompt de Comando)

Pré-requisito: PostgreSQL local, como em `docs/testes-isolamento-multitenant.md`.

```bat
cd backend
docker exec lexcontract-postgres psql -U postgres -c "CREATE DATABASE lexcontract_load"

set DATABASE_URL=postgresql://postgres:postgres@localhost:5432/lexcontract_load?schema=public
set DIRECT_URL=%DATABASE_URL%
npx prisma migrate deploy
npm run load:seed
npm run build
```

Em **outra janela** do cmd, suba a API local (as variáveis abaixo valem só para esta janela; o `LOGIN_RATE_LIMIT_MAX` alto serve apenas ao teste de login local, nunca o use em produção):

```bat
cd backend
set DATABASE_URL=postgresql://postgres:postgres@localhost:5432/lexcontract_load?schema=public
set DIRECT_URL=%DATABASE_URL%
set NODE_ENV=production
set JWT_SECRET=carga-local-segredo-sintetico-0001
set CORS_ORIGIN=http://localhost:5173
set PUBLIC_APP_URL=http://localhost:5173
set LOGIN_RATE_LIMIT_MAX=1000000
npm start
```

Na primeira janela:

```bat
npm run load:run
```

O resultado completo fica em `backend/load/results/latest.json` (ignorado pelo Git).

## 4. Execução de referência

Esta é a **única execução realizada**, em ambiente de desenvolvimento do próprio auditor, **não** na sua máquina nem em produção:

- Linux, **1 vCPU (Intel(R) Xeon(R) Processor @ 2.30GHz)**, 3.9 GB de RAM, Node v22.24.0, PostgreSQL 16 local.
- Cliente de carga, API e banco **dividiam a mesma vCPU**.
- API compilada (`node dist/src/server.js`) com `NODE_ENV=production` e armazenamento local.
- Acesso ao banco pelo driver `pg` (adapter do Prisma) no lugar do motor nativo do Prisma, porque o ambiente não conseguia baixar os binários. **O motor nativo pode ter comportamento diferente.**
- 8 conexões simultâneas (2 no login), 2 s de aquecimento e **12 s** por cenário. 1000 contratos no banco.

| Cenário | Endpoint | Conc. | Req. | Req/s | Média (ms) | p50 | p95 | p99 | Máx. | Erros |
|---|---|---|---|---|---|---|---|---|---|---|
| auth: login | `POST /auth/login` | 2 | 40 | 3.3 | 602.3 | 570.8 | 740.3 | 912.3 | 912.3 | 0% |
| contratos: listagem (20/pág.) | `GET /contracts?page=1&pageSize=20` | 8 | 1240 | 103 | 77.6 | 72.4 | 125.4 | 154 | 218.7 | 0% |
| contratos: filtro status + busca | `GET /contracts?page=1&pageSize=20&status=ativo&search=sint%C3%A9tica` | 8 | 1356 | 112.3 | 71.1 | 66.5 | 105.3 | 124.8 | 174.5 | 0% |
| contratos: detalhe | `GET /contracts/a877435a-1c96-4fad-97b5-452b998dfb80` | 8 | 2775 | 230.7 | 34.7 | 32.6 | 50.6 | 80.5 | 105.6 | 0% |
| dashboard: resumo | `GET /dashboard/summary` | 8 | 632 | 52.4 | 152.5 | 151 | 222.5 | 255.5 | 292.9 | 0% |
| dashboard: recebíveis | `GET /dashboard/receivables?period=this_month&page=1&pageSize=20` | 8 | 1005 | 83.4 | 95.8 | 95.2 | 130.5 | 155.3 | 190.7 | 0% |
| busca global | `GET /search/global?q=Sint%C3%A9tico` | 8 | 1267 | 105.2 | 76 | 75.1 | 102.2 | 138.3 | 162.9 | 0% |
| pagamentos: listagem (20/pág.) | `GET /payments?page=1&pageSize=20` | 8 | 2150 | 178.5 | 44.8 | 42.9 | 67.4 | 99.5 | 141.7 | 0% |
| pagamentos: resumo | `GET /payments/summary` | 8 | 2357 | 196.1 | 40.8 | 40.4 | 57.1 | 82.5 | 118.7 | 0% |

Todas as respostas foram 2xx (0% de erro) e o log do servidor não registrou nenhum erro durante a execução.

## 5. Leitura dos resultados

- **Login** é o mais caro por design: ~602.3 ms por login com 2 conexões, o que corresponde ao `bcrypt` de 12 rounds numa única vCPU. É o comportamento esperado de um hash de senha, não um defeito.
- **`GET /dashboard/summary`** é o endpoint de leitura mais lento (152.5 ms de média, p95 222.5 ms), seguido do resumo de recebíveis e da listagem de contratos. É também o que dispara mais consultas por requisição (14).
- Detalhe de contrato, listagem e resumo de pagamentos ficaram abaixo de ~50 ms de média com 8 conexões simultâneas.

### Gargalos e decisão sobre otimização

**Nenhuma otimização foi feita nem recomendada agora.** Não há evidência de problema: 0% de erro e p95 abaixo de 250 ms em todos os cenários de leitura. A única hipótese levantada, sem confirmação, é que o resumo do dashboard poderia agrupar suas contagens por status em uma consulta só. Ela só deve ser investigada se a carga em produção mostrar latência relevante, medindo com `EXPLAIN ANALYZE` no banco real.

## 6. Limitações

- **Uma execução, uma máquina.** Os valores acima são só referência e não devem ser citados como desempenho do produto. Rode no seu ambiente e registre o resultado e a data.
- Ambiente com **1 vCPU compartilhada** entre cliente, API e banco: os números absolutos tendem a ser piores que os de um ambiente real, e o cliente de carga também consome CPU.
- Não foi usado o motor nativo do Prisma (veja a seção 4).
- Dados pequenos (1.000 contratos, 1 escritório). Não há medição com vários escritórios concorrentes nem com volume maior.
- Só endpoints de **leitura** e o login; sem escrita, sem upload/download de documentos e sem geração de PDF.
- Carga **constante e curta** (15 s): não detecta vazamento de memória nem degradação ao longo de horas, e não é um teste de estresse (não procura o ponto de saturação).
- O ambiente real (Render gratuito + Neon) tem partida a frio, limites de CPU e latência de rede que **este teste não mede**.
