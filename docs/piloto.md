# Roteiro de piloto com usuários do público-alvo

Roteiro para avaliar o LexContract com **1 ou 2 pessoas** do público-alvo (advogados autônomos ou profissionais de pequenos escritórios). Este documento é um **modelo**: nenhuma sessão foi realizada, e **não há participantes, avaliações, depoimentos ou resultados**. Preencha as seções 5 a 7 somente com o que de fato acontecer.

> Enquanto este roteiro não for executado, o projeto **não deve** ser descrito como validado com usuários nem comercialmente.

## 1. Objetivo da avaliação

Verificar, com pessoas reais, se um advogado autônomo ou de escritório pequeno consegue, **sem ajuda**:

1. cadastrar um cliente e criar um contrato a partir de um modelo;
2. enviar o contrato e coletar o aceite eletrônico;
3. acompanhar parcelas e registrar recebimentos;
4. entender o que o sistema faz e **o que não faz** (assinatura eletrônica simples, sem ICP-Brasil; sem gateway de pagamento).

O piloto busca **problemas de uso e de adequação ao fluxo de trabalho**, não métricas de mercado. Não serve para afirmar adoção, preço ou conversão.

## 2. Perfil do participante

- 1 ou 2 pessoas: advogado(a) autônomo(a) ou profissional de escritório pequeno (até alguns advogados).
- Já elabora contratos de honorários ou de prestação de serviços e já cobra clientes.
- Participação voluntária e informada. Registre apenas um **identificador** (P1, P2) e a função; evite nome, e-mail e dados do escritório.

## 3. Preparação e regras de dados

- **Ambiente separado** (local ou instância de teste), nunca produção.
- **Somente dados fictícios** (como os do seed) **ou dados cuja utilização o participante autorizou expressamente por escrito**. Não peça contratos ou clientes reais.
- Antes de começar, explique: o que será observado, que a pessoa pode parar quando quiser e que o foco é avaliar o **sistema**, não ela.
- Se houver gravação de tela ou áudio, só com consentimento por escrito, com guarda segura e prazo de exclusão definido. Sem consentimento, registre apenas anotações.
- Não prometa conformidade com a LGPD nem validade jurídica além do que está documentado.

## 4. Tarefas (cada uma sem ajuda, com cronômetro e observação)

| # | Tarefa | Sucesso significa |
|---|---|---|
| T1 | Entrar no sistema e dizer o que vê no painel | Localiza contratos ativos e parcelas vencendo |
| T2 | Cadastrar um cliente fictício | Cliente salvo sem erro de preenchimento |
| T3 | Criar um contrato de honorários a partir de um modelo | Contrato em rascunho com o texto esperado |
| T4 | Ajustar o objeto e o valor e enviar o contrato | Contrato enviado, versão nova registrada |
| T5 | Gerar o link de aceite e "assinar" como se fosse o cliente (CPF fictício) | Contrato assinado; entende que o link é de uso único |
| T6 | Gerar as parcelas e registrar um recebimento | Parcela marcada como paga, sem registrar duas vezes |
| T7 | Encontrar um contrato pela busca e ver quem alterou o quê | Localiza o contrato e o histórico |
| T8 | Explicar com as próprias palavras o que é o aceite eletrônico do sistema | Diz que **não** é assinatura digital com certificado |

Para cada tarefa, registre: concluiu sem ajuda (sim/não), tempo, número de tropeços e comentários espontâneos.

## 5. Perguntas de feedback (após as tarefas)

1. O que foi mais fácil? O que foi mais confuso?
2. Em algum momento você não soube o que fazer em seguida? Onde?
3. Você usaria isso no lugar do que faz hoje para contratos e cobranças? O que faltaria para isso?
4. Os termos usados (status, aceite, parcela) fazem sentido para o seu trabalho?
5. O aceite eletrônico simples atenderia seus clientes, ou você precisaria de assinatura com certificado?
6. Algo no sistema gerou desconfiança sobre os dados do seu escritório?
7. Qual recurso você tirou da tela e nunca usaria? Qual está faltando?

## 6. Registro de problemas observados

| ID | Participante | Tarefa | O que aconteceu (fatos observados) | Gravidade (bloqueia / atrapalha / cosmético) | Frequência |
|---|---|---|---|---|---|
| | | | | | |

## 7. Melhorias priorizadas

Priorize por (a) gravidade, (b) quantos participantes tiveram o problema e (c) esforço. Uma melhoria só entra aqui se estiver ligada a um problema registrado na seção 6.

| Prioridade | Problema (ID) | Melhoria proposta | Decisão |
|---|---|---|---|
| | | | |

## 8. Registro das alterações realizadas após a avaliação

| Data | Problema (ID) | Alteração feita (commit/PR) | Como foi verificada |
|---|---|---|---|
| | | | |

## 9. Como relatar o resultado

- Diga exatamente o que ocorreu: "N pessoas, perfil X, tarefas T1 a T8; os problemas observados foram…; as mudanças feitas foram…".
- Não generalize a partir de 1 ou 2 pessoas, não publique depoimentos sem autorização e não use "validado" ou "aprovado pelos usuários".
- Guarde as anotações brutas fora do repositório.
