---
adr: 0003
title: Onde vive a ponte de descoberta em runtime entre loopskills e LoopZero
status: proposed
date: 2026-08-03
milestone: M28
decisores: dono do loopskills + dono do LoopZero (a decisão atravessa dois produtos)
---

# ADR 0003 — Onde vive a ponte

## Contexto

O M28 pede que um agente LoopZero real descubra uma skill que **não conhecia** e carregue o corpo
dela do registry **sem passar pelo disco**. O caminho de disco já funciona e não é o objeto:
`loopskills install` materializa em `.loopzero/skills/` e o agent-builder carrega dali (evidência de
2026-07-31).

O que existe **do nosso lado**, medido em 2026-08-03:

| peça | estado |
|---|---|
| `createRemoteSkillsManager` — `retrieve` por intenção, cache, fallback que se anuncia | `packages/sdk/src/remote-skills-manager.ts`, exportado, testado |
| `toLoopZero` → `CreateSkillSpec` do SDK 4.36.0 | provado contra `Skill.create` real |
| MCP HTTP por inquilino, no ar | M25 `[x]`, isolamento medido |

**O que falta não é código nosso: é um consumidor do outro lado.**

## Decisão a tomar

**(i) Provider no LoopZero** — o LoopZero ganha um provider que consome `loopskills-sdk`.

- ✅ A ponte fica onde o consumo acontece; nosso SDK já expõe exatamente a superfície necessária.
- ✅ O fallback já é nosso e já se anuncia como fallback.
- ❌ Exige mudança **no LoopZero** — não controlamos o repo, o release, nem a cadência.
- ❌ Acopla o LoopZero ao nosso SDK (versão, breaking changes).

**(ii) Adaptador aqui** — materializamos a skill no layout que o LoopZero já lê.

- ✅ Não exige mudança no outro produto — usa o carregador que ele já tem.
- ✅ Cadência sob nosso controle.
- ❌ **Passa pelo disco**, que é exatamente o que o M28 quer evitar. Entregaria a forma sem a
  propriedade — e um marco fechado assim mente.
- ❌ Duplica no adaptador a lógica de cache/fallback que já vive no SDK.

**(iii) MCP como a ponte** — o agente descobre por `search_skills`/`load_skill` via o servidor MCP
que o M25 já pôs no ar, sem SDK nem disco.

- ✅ **Já está no ar**, com isolamento por inquilino medido por sessão.
- ✅ Zero mudança no LoopZero se ele já fala MCP.
- ❓ **Não medido:** o `agent-builder` consome MCP? Com que transporte? É a pergunta que decide.

## Por que isto não é decidido aqui

A opção (iii) pode tornar a (i) desnecessária e a (ii) indesejável — e ela depende de um fato que
eu **não medi**: se o `agent-builder` fala MCP. O LoopZero não está neste workspace (há o
`loopzero-app`, fixture de 1 arquivo, e o pacote npm `loopzero-sdk`).

**Escrever código antes desse fato é o erro que o próprio M28 nomeia** ao pedir "ADR, não código
primeiro".

## Medição de 2026-08-03 — a opção (iii) ganhou força, e o alvo mudou de lugar

**(a) O `loopzero-sdk` suporta MCP.** O skill `loopzero-sdk` registrado neste ambiente descreve o
SDK como cobrindo *"Agent.create / Agent.prompt, Tool.create with Zod, streaming SDKMessage
events, run.wait/cancel, **MCP servers**, subagents, cron jobs, memory/context/skills"*. Se o
agente aceita servidor MCP, o servidor do M25 — **já no ar, com isolamento por inquilino medido
por sessão** — é a ponte, e nada precisa ser construído aqui.

> Força honesta desta evidência: é **documentação do SDK**, não execução do `agent-builder`.
> Basta para tornar (iii) a hipótese principal; não basta para fechar o bullet 2 do M28, que
> exige um agente real descobrindo uma skill que não conhecia.

**(b) O `agent-builder` existe em disco e foi MEDIDO** — `/home/paulo/Projetos/getloopscale/getloopscale-labs/agent-builder`.
Está fora do umbrella, mas é alcançável (eu havia afirmado "não é executável daqui" **sem
checar**; era falso, e o caminho tinha aparecido na minha própria varredura anterior).

| medição | valor |
|---|---|
| declara `loopzero-sdk` no `package.json` | **sim** |
| configura servidor MCP (`mcp` em `src/`) | **zero ocorrências** |
| conhece o `loopskills` / `loopskills` | **zero arquivos** |

**Isto decide o formato do M28.** O SDK **suporta** MCP; o agente **não o usa** e não sabe que
nosso registro existe. Então (iii) é viável e não é gratuita: exige configurar o `agent-builder`
contra o ouvinte do M25 — trabalho pequeno, em **outro repositório**, com dono possivelmente
diferente. Não é construir ponte; é ligar duas pontas que já existem.

**Consequência para o M28:** o marco provavelmente deixa de ser *construção* e vira *integração +
evidência* — configurar o `agent-builder` contra o ouvinte que já existe e registrar a execução.
Isso muda o esforço, o risco e quem precisa estar na sala.

## Próximo passo (mede, não decide)

1. **No repo `getloopscale-labs/agent-builder`** (não aqui): configurar o servidor MCP do M25 como
   fonte de skills e verificar se o agente descobre uma skill que não conhecia. Transporte HTTP,
   bearer cunhado por inquilino — o ouvinte já recusa `401` sem ele.
2. Se funcionar → (iii). O M28 vira integração + evidência; (i) fica desnecessária e (ii),
   indesejável (ela passa pelo disco, que é o que o marco quer evitar).
3. Se não funcionar → escolher entre (i) e (ii) **com o dono do LoopZero**, não sozinho.

## Consequência de não decidir

O M28 fica aberto e **bloqueia o cenário-âncora do dogfood**, que por sua vez bloqueia o
`status: running` do M7 — o critério de ship do V1. A dívida não é de código; é de uma conversa
entre dois donos.
