# Operação do banco: backup, restore e migrations

Guia para outro desenvolvedor manter e recuperar o PostgreSQL do LexContract. Os comandos de backup, restore e verificação da seção 1 foram **executados de verdade** (PostgreSQL 16 local, 18 tabelas, contagens idênticas entre origem e restauração). Eles **não** foram executados contra o Neon de produção.

> Os backups contêm dados pessoais (clientes, contratos, documentos de identificação). Nunca os versione (`*.dump` está no `.gitignore`), nunca os envie por e-mail ou chat e guarde-os criptografados.

## 1. Backup e restore

### 1.1 Backup

Use a **conexão direta** do banco (`DIRECT_URL`, a mesma usada pelas migrations), não a conexão por pooler. O cliente (`pg_dump`) deve ter versão **igual ou superior** à do servidor.

Banco local em Docker (Windows, Prompt de Comando):

```bat
docker exec lexcontract-postgres pg_dump -U postgres -Fc --no-owner --no-privileges -f /tmp/lexcontract.dump lexcontract
docker cp lexcontract-postgres:/tmp/lexcontract.dump lexcontract-AAAA-MM-DD.dump
```

> Não use `pg_dump ... > arquivo` no PowerShell: ele recodifica a saída e **corrompe** o dump binário. Gerar o arquivo dentro do contêiner e copiá-lo (como acima) evita o problema.

Banco remoto (por exemplo, Neon), com `psql`/`pg_dump` instalados na máquina:

```bat
pg_dump -Fc --no-owner --no-privileges -d "%DIRECT_URL%" -f lexcontract-AAAA-MM-DD.dump
```

`-Fc` gera o formato custom (comprimido, permite restore seletivo); `--no-owner --no-privileges` evita depender dos papéis do servidor de origem.

### 1.2 Restore (sempre em um banco NOVO)

**Nunca restaure por cima do banco de produção.** Restaure em um banco separado, verifique e só então decida o que fazer.

```bat
docker cp lexcontract-AAAA-MM-DD.dump lexcontract-postgres:/tmp/restore.dump
docker exec lexcontract-postgres psql -U postgres -c "CREATE DATABASE lexcontract_restore_check"
docker exec lexcontract-postgres pg_restore -U postgres --no-owner --no-privileges --exit-on-error -d lexcontract_restore_check /tmp/restore.dump
```

`--exit-on-error` interrompe no primeiro erro, em vez de produzir um banco parcialmente restaurado.

### 1.3 Verificar a integridade da restauração

1. **Contagem exata de linhas por tabela**, comparando origem e restauração com `backend/scripts/ops/row-counts.sql`:

   ```bat
   docker cp backend\scripts\ops\row-counts.sql lexcontract-postgres:/tmp/row-counts.sql
   docker exec lexcontract-postgres psql -U postgres -d lexcontract                    -At -f /tmp/row-counts.sql > origem.txt
   docker exec lexcontract-postgres psql -U postgres -d lexcontract_restore_check      -At -f /tmp/row-counts.sql > restaurado.txt
   fc origem.txt restaurado.txt
   ```

   O `fc` deve responder "Nenhuma diferença encontrada". Se o banco de origem recebeu escritas depois do dump, as contagens podem divergir legitimamente: compare com um instante em que ele esteja parado.
2. **Estado das migrations** no banco restaurado (aponte `DATABASE_URL` e `DIRECT_URL` para ele):

   ```bat
   cd backend
   npx prisma migrate status
   ```

   Deve informar "Database schema is up to date!". Qualquer migration pendente ou com falha precisa ser entendida antes de usar o banco.
3. **Teste de fumaça da aplicação:** suba a API apontando para o banco restaurado, faça login, abra um contrato e a lista de parcelas.

Contagens idênticas provam que as linhas foram restauradas, não que os dados estão corretos. A verificação de negócio (passo 3) continua sendo necessária.

### 1.4 Frequência e retenção

O repositório **não configura backups automáticos**. A garantia depende do provedor do banco (confira no painel do Neon o histórico de restauração disponível no seu plano). Enquanto isso não estiver confirmado, faça um `pg_dump` manual **antes de toda migration** (seção 3) e guarde ao menos o último.

## 2. Evitar operações acidentais no banco de produção

- **Nunca deixe uma `DATABASE_URL` de produção no seu shell ou `.env` local.** A de produção deve existir só no painel do provedor (Render) e nos secrets.
- **Os testes de integração apagam dados** (`TRUNCATE`). Eles recusam rodar contra qualquer banco cujo nome não termine em `_test`. O gerador de dados de carga exige `_load`. Se um comando destrutivo recusar rodar, não contorne: corrija a variável.
- **Comandos proibidos em produção:** `prisma migrate reset` (apaga tudo), `prisma db push` (altera o schema sem registrar migration) e `prisma migrate dev` (feito só para desenvolvimento e pode propor reset).
- Antes de qualquer comando que escreve, confira o destino: `echo %DATABASE_URL%` (o nome do host e do banco).
- Para consultar produção, prefira um papel **somente leitura**. Isso é uma recomendação: o repositório não cria esse papel.

## 3. Cuidados antes de rodar migrations

1. **Backup antes** (seção 1.1) e confirme que o arquivo abre (`pg_restore --list arquivo.dump`).
2. **Leia o `migration.sql`** gerado. Procure `DROP`, `ALTER ... TYPE`, `NOT NULL` sem `DEFAULT` e `CREATE INDEX` em tabelas grandes (travam escrita).
3. **Ensaie num banco restaurado do backup**: restaure (seção 1.2), aponte as variáveis para ele e rode `npx prisma migrate deploy`. Se falhar ali, falharia em produção.
4. **Prefira migrations aditivas e compatíveis com a versão anterior do código** (veja "Alterações incompatíveis", abaixo). A versão antiga do app continua no ar enquanto a nova sobe.
5. **Evite deploys concorrentes**: dois contêineres executando `migrate deploy` ao mesmo tempo.
6. A CI já aplica todas as migrations num banco limpo a cada push, o que valida que elas rodam do zero, mas **não valida o efeito sobre dados existentes**.

## 4. Prisma e migrations

### 4.1 Criar uma migration (desenvolvimento)

```bat
cd backend
npx prisma migrate dev --name descricao_curta
```

Isso altera `prisma/schema.prisma`, gera `prisma/migrations/<data>_<nome>/migration.sql`, aplica no banco de desenvolvimento e regenera o cliente. Revise o SQL e faça o commit **da pasta da migration junto com o schema**.

### 4.2 Aplicar

| Ambiente | Como | Observação |
|---|---|---|
| Desenvolvimento | `npx prisma migrate dev` | Pode propor reset do banco local, o que é aceitável só aqui |
| Testes / CI | `npx prisma migrate deploy` | Em banco `_test` limpo |
| Produção | **Automático no start do contêiner**: o `CMD` do `backend/Dockerfile` roda `npx prisma migrate deploy && node dist/src/server.js` | Se a migration falhar, a API não sobe; o Render mantém a versão anterior no ar (veja `docs/ci-cd.md`) |
| Manual (qualquer ambiente) | `npx prisma migrate deploy` com `DATABASE_URL` e `DIRECT_URL` do alvo | Só aplica as pendentes; nunca gera nem reseta |

Para ver o estado: `npx prisma migrate status`.

### 4.3 Migration com falha

Quando uma migration falha, o Prisma a marca como falha em `_prisma_migrations` e **recusa aplicar qualquer outra** (erro `P3009`). Isso trava o startup da API até alguém resolver. Ela pode ter sido aplicada **parcialmente**.

1. Leia o erro no log do deploy e identifique a migration.
2. Confira no banco o que de fato foi aplicado (`\d tabela` no `psql`).
3. **Corrija a causa em um banco restaurado do backup primeiro.**
4. Se a migration ainda **não foi aplicada em nenhum outro ambiente**: desfaça manualmente os efeitos parciais, corrija o SQL e marque a falha como revertida: `npx prisma migrate resolve --rolled-back <nome_da_migration>`. Em seguida, `migrate deploy` de novo.
5. Se ela **já foi aplicada em outro ambiente**: não edite o arquivo. Crie uma nova migration que complete ou corrija o estado e, se o objeto já existir no banco, use `npx prisma migrate resolve --applied <nome>` para registrar o que já está feito.
6. Registre o ocorrido no `CHANGELOG.md`.

### 4.4 Alterações incompatíveis

Não modifique uma migration já aplicada: o checksum muda e o Prisma acusa divergência. Para mudanças que quebram a versão anterior do código, faça em fases (*expand/contract*), cada uma com seu deploy:

1. **Expandir:** adicione a coluna/tabela nova (nula ou com `DEFAULT`), mantendo a antiga. O código antigo continua funcionando.
2. **Migrar:** o código passa a escrever nos dois lugares e lê do novo; faça o *backfill* dos dados.
3. **Contrair:** só depois que nenhuma versão em produção usa a coluna antiga, remova-a numa migration à parte.

Renomear coluna, mudar tipo, tornar coluna `NOT NULL` e remover coluna seguem esse roteiro. Remover coluna é irreversível sem restore do backup.

### 4.5 Rollback de migration

O Prisma **não tem migration "para baixo"**. Não existe desfazer automático e **não se recomenda** escrever um `DROP` manual para "voltar" uma migration que criou ou alterou dados: isso apaga os dados gravados desde então. As opções são, em ordem de preferência: (1) migration corretiva para frente; (2) restore do backup em banco novo e troca da conexão, aceitando perder o que foi gravado depois do backup. Veja `docs/operacao-recuperacao.md`.
