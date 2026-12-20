# Integridade transacional: contratos, aceite eletrônico e pagamentos

Este documento descreve os testes de integridade (repetição, concorrência e falha no meio da transação) e as correções que eles motivaram. Nenhum estado, regra de negócio ou integração nova foi criado: valida-se a máquina de estados e o módulo financeiro que já existiam.

## 1. Arquivos

| Arquivo | O que valida |
|---|---|
| `backend/tests/integration/contract-lifecycle.test.ts` | Máquina de estados, repetição, concorrência e falha transacional do contrato |
| `backend/tests/integration/payment-integrity.test.ts` | Registro duplicado/concorrente/repetido, falha na transação e consistência com os indicadores |
| `backend/tests/integration/signature-integrity.test.ts` | Um único link ativo por contrato, atomicidade do aceite e corridas assinar × cancelar × gerar link |
| `backend/tests/integration/client-integrity.test.ts` | Corrida em índice único (cadastro simultâneo do mesmo documento) |
| `backend/tests/integration/helpers/fault.ts` | Ferramentas de teste: falha injetada e cenário de leitura obsoleta |

O fluxo de aceite público já tinha testes de expiração, reutilização, substituição por novo link, assinatura simultânea do mesmo token, vínculo com a versão e token fora do banco em texto puro (`public-signature.test.ts`). Eles não foram duplicados.

## 2. Técnicas

- **Oráculo escrito à mão.** A matriz de transições (9 estados × 8 destinos = 72 pares) está no teste, independente de `src/`. Se alguém alterar `status-map.ts`, o teste falha e obriga a revisar a regra.
- **Leitura obsoleta, de forma determinística** (`staleRead`). Uma transação segura o lock da linha; a requisição lê o estado antigo e para no UPDATE; o estado é alterado "por fora"; o lock é liberado. Isso reproduz a corrida sem depender de timing.
- **Concorrência real** com `Promise.all` e várias rodadas, para pegar interleavings que o cenário determinístico não cobre.
- **Falha injetada no meio da transação.** Um trigger no banco de teste faz o INSERT em `audit_logs` falhar para uma ação escolhida. Como toda operação grava a auditoria na mesma transação, isso prova se algo ficou pela metade. O trigger e a tabela auxiliar `_test_fault` são criados e removidos pela própria suíte, **apenas no banco de teste**.

## 3. Problemas comprovados e correções

Cada linha abaixo falhava **antes** da correção (11 falhas em 121 testes) e passa **depois** (121/121, em 3 execuções seguidas).

| # | Problema comprovado | Onde | Correção |
|---|---|---|---|
| 1 | Duas mudanças de status simultâneas terminavam em transição ilegal (`CANCELADO → ASSINADO`) e ambas respondiam 200 | `ContractService.updateStatus` | `UPDATE` condicional pelo status lido; quem perde recebe 409 (mesmo padrão já usado em `renew` e na revisão interna) |
| 2 | Um contrato cancelado por outra operação era "reaberto" como assinado | idem | idem |
| 3 | Uma edição que chegava depois do envio gravava versão nova em contrato já ENVIADO | `ContractService.update` | `UPDATE` condicional exige `RASCUNHO` (também serializa edições simultâneas) |
| 4 | 5 registros simultâneos da mesma parcela: **5 × 200** e 3 auditorias para uma parcela | `PaymentService.registerPayment` | Baixa condicional `PENDING → PAID`; as demais recebem 409 |
| 5 | A baixa feita por outra operação era sobrescrita (forma e data de pagamento trocadas) | idem | idem |
| 6 | Uma parcela já paga podia ter o valor editado se a baixa ocorresse entre a leitura e a gravação | `PaymentService.update` | `UPDATE` condicional exige `PENDING` |
| 7 | Gerações simultâneas de link deixavam **2 links ativos** | `ContractSignatureService.createLink` | Lock da linha do contrato (`SELECT ... FOR UPDATE`) na transação |
| 8 | Era criado link ativo para contrato cancelado entre a leitura e a gravação | idem | Status revalidado sob o lock |
| 9 | Cadastro simultâneo do mesmo documento de cliente respondia **500** | `error-handler` | `P2002` (violação de unicidade) passa a responder 409, sem expor detalhes do banco |
| 10 | Efeito da correção 7, achado pelos próprios testes: assinar e gerar novo link ao mesmo tempo travavam em ordem inversa e geravam **deadlock** (500) | `ContractSignatureService.sign` | O aceite passa a travar o contrato primeiro, na mesma ordem que `createLink` (contrato → assinatura) |

Não houve migration: as correções usam travas de linha e `UPDATE` condicional, sem índice novo.

## 4. Suspeita descartada

Duas edições simultâneas do mesmo rascunho **não** colidiam no número de versão: o `UPDATE` que precede a leitura da última versão já travava a linha. O teste continua no conjunto como proteção contra regressão.

## 5. Comprovadamente correto antes das mudanças

- **Atomicidade sob falha:** com falha injetada, contrato, edição, renovação, parcelas, link e aceite não deixam estado parcial, e o retry conclui uma única vez.
- **Repetição:** repetir o mesmo `PATCH` de status é idempotente (sem auditoria nem notificação duplicadas); repetir uma renovação (retry após timeout) é recusado e o reajuste não é aplicado duas vezes; repetir um registro de recebimento responde 409 sem regravar nada.
- **Pré-requisitos:** nenhuma etapa é pulada (72 pares, `approve`/`reject`/`submit-review`/`renew`/edição fora do estado correto → 409 sem efeitos).
- **Consistência financeira:** a soma das parcelas é exata em centavos e os indicadores (`/payments/summary`) batem com a soma do banco após registros repetidos e concorrentes.

## 6. Mudanças observáveis na API

- Em corrida, a operação que perde recebe **409** (`CONFLICT`) com mensagem de recarregar, em vez de 200 ou 500. Sem concorrência, nada muda.
- Cadastros que esbarram num índice único por corrida respondem **409** em vez de 500, em qualquer rota.
- O aceite público passa a adquirir um lock na linha do contrato (a resposta e o contrato da API não mudam).

## 7. Como executar

```powershell
cd backend
# banco de teste e variáveis: veja docs/testes-isolamento-multitenant.md, seção 2
npx vitest run tests/integration/contract-lifecycle.test.ts tests/integration/payment-integrity.test.ts tests/integration/signature-integrity.test.ts tests/integration/client-integrity.test.ts
```

## 8. Limitações

- Os testes de concorrência com `Promise.all` são probabilísticos: provam presença de falha quando ela ocorre, não a ausência em todos os interleavings. Por isso cada corrida relevante também tem um cenário determinístico (`staleRead`).
- A falha injetada cobre falhas **dentro** da transação. Queda de rede, timeout de pool ou perda de conexão não são simuladas.
- Não há idempotency-key por requisição. A segurança contra repetição vem do estado (uma parcela só passa de pendente a paga uma vez; a renovação exige data posterior).
- Cada instância do app usa seu próprio pool; as travas são do banco, então valem também com várias instâncias. Isso não foi testado com mais de uma instância.
- O isolamento de transação padrão (READ COMMITTED) foi mantido.
