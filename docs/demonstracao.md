# Demonstração do LexContract

Roteiro para apresentar o produto **sem nenhuma configuração privada** (sem e-mail, Web Push, 2FA ou storage em nuvem) e revisão do que a demonstração expõe. A demo pública está em <https://law-contract-management.pages.dev>.

## 1. Subir a demonstração localmente

Pré-requisitos: Node.js 20+, npm e PostgreSQL 16 (ou o Docker Compose do repositório).

```bash
cd backend
cp .env.example .env     # defina DATABASE_URL, JWT_SECRET e SEED_PASSWORD (uma senha de demonstração qualquer)
npm install
npm run db:migrate
npm run db:seed          # dados fictícios (seção 2)
npm run dev              # API em http://localhost:3333
```

Em outro terminal, na raiz do repositório: `npm install && npm run dev` e abra o endereço indicado pelo Vite.

O login usa o e-mail do papel desejado (seção 2) e a senha definida em `SEED_PASSWORD`.

## 2. Dados demonstrativos (fictícios)

O seed cria um escritório fictício e, para ele:

| Recurso | O que existe |
|---|---|
| Usuários | 1 ADMIN, 1 LAWYER e 1 ASSISTANT (`muryllo@`, `advogado@` e `assistente@escritorio.com.br`) |
| Clientes | 3 (2 ativos, 1 inativo), pessoas físicas e jurídica |
| Modelos de contrato | 3 (2 ativos, 1 rascunho) |
| Contratos | 4: um ATIVO, um ENVIADO, um RASCUNHO e um ENCERRADO |
| Pagamentos | 3 parcelas: 1 paga e 2 pendentes |

## 3. Roteiro sugerido (cerca de 10 minutos)

1. **Login como ADMIN.** Dashboard com indicadores, contratos por status e vencimentos.
2. **Clientes e modelos.** Lista, busca e cadastro de um cliente (CPF/CNPJ com validação).
3. **Novo contrato** a partir de um modelo: o texto é gerado com as variáveis do cliente e do advogado e a versão 1 fica registrada.
4. **Editar o rascunho** (gera a versão 2) e **enviar** o contrato (status ENVIADO, com notificação ao responsável).
5. **Aceite eletrônico:** no contrato enviado, gerar o link de aceite e abri-lo em uma janela anônima. Preencher nome, um CPF fictício válido (por exemplo `529.982.247-25`) e consentir. O contrato passa a ASSINADO, e a assinatura registra IP, data do servidor e o hash da versão exata. Repetir o link mostra que ele é de uso único.
6. **Pagamentos:** gerar parcelas de um contrato ativo e registrar um recebimento. Tentar registrar de novo é recusado.
7. **Auditoria** (quem fez o quê) e **busca global**.
8. **Papéis:** entrar como ASSISTANT e mostrar que ele não cria contratos nem gerencia usuários (403 no backend, não só na interface).
9. **Aprovação interna** (opcional): em Configurações, o ADMIN habilita o fluxo; o ASSISTANT passa a redigir e enviar para revisão, e o LAWYER aprova.

## 4. O que **não** funciona sem configuração privada

| Recurso | Precisa de |
|---|---|
| E-mails de alerta | `EMAIL_ENABLED`, provedor (EmailJS) e suas chaves |
| Web Push | Chaves VAPID |
| 2FA (TOTP) | `TWO_FACTOR_ENCRYPTION_KEY` |
| Documentos em nuvem | `STORAGE_DRIVER=neon-s3` e credenciais S3 (por padrão, o disco local) |
| Alertas agendados | Workflow do GitHub com `CRON_SECRET` e `BACKEND_URL` (só a renovação está agendada) |

## 5. Revisão da demonstração e da documentação

Revisão feita sobre o código e a documentação do repositório. A **demo pública não foi acessada** nesta revisão (nem seus dados ou credenciais).

| Verificação | Resultado |
|---|---|
| Dados demonstrativos coerentes | **Sim** no seed (seção 2): os 4 estados de contrato e as parcelas paga/pendente permitem mostrar os fluxos principais |
| Credenciais de demonstração documentadas | **Local: sim** (e-mails dos 3 papéis e senha por `SEED_PASSWORD`; o README antigo citava `Senha@123`, que não existe no código, e foi corrigido). **Demo pública: não** — não há credencial publicada, e o repositório não diz se existe um usuário de demonstração |
| Segredos no repositório | Varredura por padrões de chaves (chaves privadas, tokens do GitHub, Resend, AWS, URLs de banco remotas com senha): **nenhuma ocorrência**. `.env` está no `.gitignore` |
| Informações pessoais ou sensíveis | Nenhum dado de cliente real encontrado. **Atenção:** o seed usa o primeiro nome do autor ("Muryllo Rocha") no administrador de demonstração e domínios com aparência de reais (`escritorio.com.br`, `rochaadvocacia.com.br`, `technova.com.br`), além de telefones e CNPJ inventados. Se algum desses domínios existir, e-mails de teste poderiam chegar a terceiros caso o envio de e-mail estivesse habilitado |
| Fluxos principais sem configuração privada | **Sim** (seção 3) |
| Limitações documentadas | **Sim**: README principal, seção "Limitações conhecidas" |

### Pendências (decisão do autor)

1. Definir e documentar **como acessar a demo pública** (usuário de demonstração, senha rotacionável, escopo somente de dados fictícios) ou declarar que ela é só visual.
2. Trocar no seed os domínios por domínios reservados (`.example`, `.test`) e o nome do administrador por um nome fictício. Esta mudança envolve `backend/prisma/seed.ts`, `seed.test.ts`, `e2e/helpers.ts` e os READMEs, e os testes E2E precisam rodar depois. Ela **não foi feita** nesta etapa por esse risco.
3. Confirmar que o envio de e-mail está desabilitado (`EMAIL_ENABLED=false` ou `EMAIL_PROVIDER=none`) no ambiente da demo pública.
