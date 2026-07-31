# Changelog

Todas as mudanças notáveis deste projeto são documentadas neste arquivo.

O formato segue [Keep a Changelog](https://keepachangelog.com/) e o projeto adere
ao [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **O control plane passa a poder emitir credenciais do registry para qualquer cliente.** A rota de administração deriva o cliente do próprio chamador e exige que o alvo seja membro dele — é a rota de um humano administrando o próprio time, e o teto de privilégio nasce ali. Não havia caminho para o plano de controle emitir em nome de um cliente qualquer, que é o que o modelo de credencial por cliente exige. Agora existe uma **rota separada**, com **credencial própria**: colapsar os dois casos num só enfraqueceria as checagens de associação e de escalada para um dos caminhos, e uma verificação de segurança com um "a menos que" é a que ninguém audita depois. A credencial de plataforma vive só no plano de controle e **uma chave de usuário comum não a substitui** — se substituísse, qualquer credencial vazada viraria um emissor. Sem a credencial configurada a rota **não existe** (404), porque um serviço que expõe provisionamento por omissão é pior que um que não o expõe: o operador acredita que está desligado. (#M22)

### Changed
- **A montagem do servidor passou a resolver os escopos pelo tipo do domínio, sem conversão manual.** O fixture de teste declarava a lista de escopos como texto livre e a convertia na fronteira; agora usa o tipo do contrato diretamente, e o compilador recusa um escopo que não exista. Uma conversão manual num teste de autorização é o ponto exato onde um escopo inventado passaria despercebido — e o teste continuaria verde. Sem mudança de comportamento. (#review-2026-07-31)

### Added
- **Os escopos das chaves passam a valer de verdade.** `requireScope` existia, era testado, e **não estava aplicado a nenhuma rota**: uma chave emitida só para leitura publicava e apagava como qualquer outra — o vocabulário de escopos era decorativo. A distinção que isto restaura: **papel** governa pertencimento (quem é do workspace), **escopo** governa capacidade (o que aquela credencial pode fazer). Sem a segunda dimensão, delegar uma chave de leitura entregava poder de escrita junto. Publicar, atualizar e apagar agora exigem capacidade de escrita; ler segue aberto a quem só lê; e administrador implica escrita, para que a hierarquia não vire burocracia que ninguém cumpre. **O teste de isolamento entre clientes foi fortalecido junto**: o intruso dele passa a ter poder máximo, para que a única coisa entre ele e o recurso alheio seja a fronteira de cliente — antes, com escopo vazio, ele começaria a ser barrado pela capacidade e o teste deixaria de alcançar o guard que audita. (#review-2026-07-31)

### Added
- **A autenticação passa a existir de verdade no serviço, e não só no código.** O ponto de montagem do servidor construía a aplicação **sem** autenticação, limite de requisições nem distribuição — todos opcionais, nenhum ligado. Quatro marcos estavam escritos, testados e **inalcançáveis**: o serviço implantado respondia a qualquer um sem credencial. A peça que faltava era o adaptador de leitura de chaves, que existia apenas como interface e nunca fora implementado — sem ele não havia como construir o verificador contra o banco. Agora existe, e a exigência de credencial é **decidida por ambiente**, como nos outros serviços do ecossistema: ligar por omissão devolveria 401 a todo cliente já integrado no deploy seguinte, sem aviso. Medido com o binário real: saúde e versão continuam públicas (o painel depende delas), as demais rotas devolvem 401 sem credencial e 401 com credencial inválida, e uma chave válida entra vendo **apenas o próprio catálogo** — o cliente vem da credencial, não de um parâmetro. (#review-2026-07-31)
- **O ponto de montagem virou testável.** A tradução ambiente → configuração foi separada do ciclo de vida do processo, e o servidor só sobe quando é de fato o programa executado. Antes, importar o módulo **iniciava o servidor** e derrubava o processo — mais uma razão pela qual ninguém testava a montagem: ela não podia ser importada. É a lacuna que deixou quatro marcos desligados sem que nenhum teste reclamasse. (#review-2026-07-31)

### Changed
- **Uma falha do registry chegava ao agente como "nenhuma skill encontrada".** O cliente MCP colapsava toda resposta de erro em lista vazia. `[]` diante de um servidor fora do ar diz ao agente que o catálogo está vazio, quando a verdade é que não foi possível perguntar — e ele segue a tarefa com essa conclusão, que é a pior resposta possível justamente por ser plausível. Agora só o "não encontrado" é valor de domínio; qualquer outra falha é declarada como erro, que o agente sabe tratar. **O teste que existia travava o comportamento errado** e foi corrigido junto: um teste que defende o defeito é mais perigoso que a ausência de teste. Achado pelo `/review`. (#review-2026-07-31)
- **A rota de download da skill passa a ter teste do lado do servidor.** Ela nasceu nesta mesma série para corrigir um campo que a API nunca devolveu, e até agora só a camada de banco tinha cobertura — o defeito original foi exatamente uma camada testada sobre outra que ninguém exercitou, e repetir a omissão na correção seria a mesma falha um nível acima. Os testes novos cobrem o tipo do conteúdo, o cabeçalho de integridade, os bytes devolvidos, e o controle que impede que **conhecer o identificador de uma revisão baste para baixá-la** sob outra skill. Achado pelo `/review`. (#review-2026-07-31)

### Fixed
- **A busca semântica estava cega para todo cliente, e o texto indexado podia vir da skill de outro.** Dois defeitos no mesmo módulo. O primeiro: ao montar o texto a ser indexado, a consulta casava a revisão com a skill **apenas pelo identificador da skill** — e como a identidade real é o par (cliente, skill), a revisão de um cliente casava com a linha de outro: nome e descrição do vizinho entravam no índice deste, e a verificação de "skill apagada" passava a ser lida da linha errada, reindexando o que havia sido removido. O segundo: ao gravar o vetor, o cliente não era registrado, então a busca vetorial — que junta corretamente por cliente — **nunca casava** e devolvia zero resultados para qualquer cliente que não fosse o padrão. Não é vazamento: é a descoberta semântica simplesmente não funcionando. O teste de isolamento existente mascarava o segundo porque semeia o vetor direto no banco, já com o cliente correto. Achados pelo `/review`. (#review-2026-07-31)
- **Uma skill publicada era gravada no cliente errado.** O trabalho de criação/atualização passa por uma fila, e o inquilino **não atravessava a fila**: o payload do job não carregava o workspace, e o processador caía num padrão que escrevia tudo no cliente `default`. O autor publicava, recebia a confirmação, e **não encontrava a skill depois** — a leitura dele filtra pelo próprio workspace. Todo o isolamento provado até aqui era do caminho de **leitura**; o de escrita é assíncrono e não propagava nada. Passou despercebido porque os testes de isolamento semeiam dados direto no banco, já com o cliente correto: provam que a leitura respeita o escopo, sobre linhas que nunca passaram pelo caminho de escrita. Achado pelo `/review`. (#review-2026-07-31)
- **A proveniência de uma skill devolvia o publicador de OUTRO cliente.** `GET /v1/skills/{id}/provenance` consultava a tabela filtrando só por `skill_id`, com `limit(1)` e sem ordenação. A chave primária é o par **(workspace, skill)** — e é assim de propósito, senão o primeiro cliente a registrar `deploy-helper` bloquearia o nome para todos os outros para sempre. Duas linhas com o mesmo id em clientes distintos são o caso **normal**, e a devolvida era arbitrária. Dois modos de falha, e o segundo é o grave: negar a proveniência da própria skill privada, sombreada por uma homônima alheia; ou **devolver o identificador de usuário de outra organização** como se fosse quem publicou a skill perguntada. Não é dado público lido por quem pode — é atribuir o publicador de uma organização a uma skill de outra. Achado pelo `/review` (dois revisores, independentemente) e reproduzido por teste antes da correção. (#review-2026-07-31)
- **`loopskills install` nunca funcionou contra o registry real — e o teste dizia que sim.** O comando lia um campo `payload_base64` do metadado da revisão; a API **nunca** devolveu esse campo, e contra o servidor implantado ele morria em `Buffer.from(undefined)`. O teste de contrato não pegava porque o duplo **inventava** o campo: ele concordava com a expectativa do cliente, e ninguém confrontou os dois lados com o servidor. Os bytes sempre estiveram no banco, gravados pelo publish — faltava a rota de leitura. Agora `GET /v1/skills/{id}/revisions/{rev}/payload` serve o zip como binário (não base64 dentro do JSON, que infla 33% e faria toda listagem carregar o pacote inteiro), amarrado ao skill da URL para que o id da revisão não vire credencial sozinho, sob o mesmo filtro de inquilino do metadado — aqui o que vazaria não é dado, é o corpo executável que o agente do outro cliente carregaria. A verificação de integridade antes de escrever no disco continua onde estava. Os duplos dos testes passam a espelhar o formato medido do servidor. O leitor do payload devolve a coluna direto: havia ali um normalize defensivo (`Buffer.isBuffer(x) ? x : Buffer.from(x as Uint8Array)`) escrito para "não depender" de o `bytea` voltar como `Buffer`, e o lint mostrou que a asserção que ele exigia era desnecessária — o tipo da coluna **já é** `Buffer`. A guarda não protegia de nada que o tipo permitisse: era complexidade com aparência de zelo.
- **Skill instalada do registry era invisível para agentes LoopZero.** A CLI escrevia apenas em `.claude/skills/`, layout do `openskills` adotado pela decisão 4 do ADR 0005 — correta para ele. O que faltava é que os dois layouts servem consumidores **diferentes**: medido em `loopzero-agents` 6.0.0, o pacote descobre skills exclusivamente em `.loopzero/skills/<nome>/SKILL.md` e não tem uma única referência a `.claude`. Num agente LoopZero real as duas pastas coexistem, e só a segunda é carregada. `loopskills install --runtime loopzero` passa a entregar no lugar onde o destinatário olha; o default segue `claude`, então o ADR 0005 não é revogado — é completado. Um `--runtime` desconhecido é **recusado na fronteira** em vez de cair no default em silêncio, porque uma instalação que diz ter dado certo e não chega ao agente é exatamente o defeito que isto corrige.

### Added
- **Medição do provedor remoto contra o registry real** (M7, parcial): um script exercita o provedor de skills contra um servidor de verdade e reporta acerto e latência. A primeira execução deu **503 ms** e reprovaria a meta de 200 ms — o número estava certo e a leitura, errada: media o túnel de rede, não o serviço. Medido no próprio servidor, o **p95 é 14,7 ms**. A evidência registra a correção junto com o resultado, porque um número sem a condição em que foi obtido é pior que número nenhum. **Não fecha o milestone**: uso automatizado não é adoção, e o item permanece aberto até haver um agente usando o registry em trabalho real.
- **SDK e provedor remoto para agentes** (M16 e M7): um cliente tipado cujo cliente vem da credencial, não de um parâmetro — passar o identificador por argumento convidaria quem usa a lê-lo de um lugar que o usuário controla. Erros são classificados entre **transitórios e definitivos**, e o desconhecido é tratado como definitivo: assumir o contrário produz laço de retentativa sobre um erro que nunca passa, que é como um cliente derruba o servidor tentando ajudá-lo. Quando o servidor diz **quando voltar**, o cliente obedece em vez de aplicar a própria espera. O provedor para agentes **nunca lança**: se o registry piscar, ele usa o cache — mesmo vencido, porque são as skills reais, só desatualizadas — ou as locais, e sinaliza a degradação. Um agente no meio de uma tarefa não pode morrer porque o registry oscilou.
- **Servidor MCP** (M15): agentes descobrem e obtêm skills por três ferramentas — buscar por intenção, obter por identificador, listar revisões. **O cliente nunca é argumento de ferramenta**: ele vem da credencial do servidor. A distinção é de segurança, não de estilo — um agente monta argumentos a partir de texto que pode conter instrução injetada, e "busque no workspace da empresa X" atravessaria o isolamento se o cliente viesse dali. Há teste que reprova se alguém adicionar esse parâmetro no futuro. A quantidade de resultados é limitada: sem teto, o agente enche a própria janela de contexto com o que não vai ler.
- **Catálogo público curado** (M14): skills passam a ter visibilidade — privada ao workspace, compartilhada na organização, ou pública no catálogo. A busca cobre **as suas mais as públicas**, e cada resultado **declara de onde veio**: uma skill pública é código de terceiro que o agente vai carregar, e sem essa marca o consumidor não distingue o que o próprio time publicou do que veio de fora. O padrão é **privada** — visibilidade só aumenta por ação explícita de um administrador, nunca por omissão. Promover grava **quem publicou e quando**, na mesma escrita, e é **reversível**: voltar a privada remove a skill da busca de todos os outros clientes e limpa a procedência, porque manter a procedência afirmaria que a skill está publicada por alguém quando não está mais publicada por ninguém.
- **Pacotes publicáveis no npm** (M18): `loopskills` e `loopskills-cli` deixam de ser privados e ganham build de publicação, com um workflow que publica **apenas em tag** — publicar a cada commit criaria versões que ninguém pode desfazer, já que o npm não permite republicar. O workflow verifica o `dist` antes de publicar (pacote sem build instala sem erro e falha no primeiro import) e, depois, prova que `npx loopskills-cli` executa a partir do registry. Os validadores de pacote **mudaram do servidor para o núcleo compartilhado**: a CLI os usa no caminho normal de uso, e enquanto moravam no servidor, publicá-la arrastaria banco de dados, fila e framework HTTP para dentro de um cliente de linha de comando.
- **Telemetria de adoção para quem publica** (M21): cada instalação registra bundle, skill, revisão e credencial **por identificador — nunca pelo valor**, porque telemetria costuma ter retenção mais longa e acesso mais amplo que credencial, e guardar o segredo ali criaria uma segunda cópia do cofre. O dono do bundle consulta instalações por skill e por versão numa janela; **o consumidor nunca vê adoção**, nem a do próprio bundle — quantos outros clientes instalaram é informação do negócio de quem publica. Um fornecedor não consegue inferir a atividade de outro **nem por diferença de totais**. O registro acontece fora do caminho da resposta: uma falha de telemetria não pode virar falha de instalação.
- **Documentação operacional e benchmarks** (M17): `docs/ARCHITECTURE.md` declara conformidade com o padrão do ecossistema **e lista os desvios com o ADR de cada um** — uma declaração de conformidade sem a lista de desvios não é conformidade, é omissão. `docs/RUNBOOK.md` começa cada seção pelo **sintoma**, que é o que você tem em mãos quando algo quebra. `docs/credential-rotation.md` separa os três tipos de credencial, porque rotacioná-los da mesma forma produz queda — e explica por que emitir vem antes de revogar. `benchmarks/` traz os números **medidos** da busca sob filtro de cliente, com o comando que os reproduz e uma seção explícita sobre o que eles não provam.
- **Instrumentação e SLO de busca** (M17, em andamento): cada requisição registra rota, status, cliente e latência, correlacionados pelo mesmo identificador de rastreamento que já percorre operação, fila e webhook — sem criar um segundo identificador, que quebraria a correlação existente. As latências são agregadas **por padrão de rota** (`/v1/skills/{id}`), não por valor: agregar por identificador criaria uma série por skill e derrubaria o coletor. O alvo de p95 da busca é **200 ms**, verificável a qualquer momento — e o alarme só dispara com amostras suficientes, porque alarmar sobre três requisições treina o time a ignorar o alarme.
- **Rota de distribuição com quota** (M20): o cliente do seu cliente consulta o bundle apresentando apenas a credencial que você emitiu — ele não é membro do workspace, não tem papel, e nada além do bundle concedido lhe é visível. Credencial inválida, revogada, expirada ou de outro fornecedor recebem **a mesma resposta de "não existe"**, para que ninguém descubra pacotes alheios por tentativa. A resposta **não revela o identificador do fornecedor**. A quota é **por credencial**, não por fornecedor: um cliente descuidado não derruba o serviço para os demais clientes do mesmo fornecedor — e ao exceder vem `Retry-After`, porque aqui quem retentaria é o cliente de outra empresa, e a carga cairia sobre um fornecedor que não fez nada.
- **Distribuição para os clientes dos seus clientes** (M20, em andamento): um cliente empacota um subconjunto do próprio catálogo num **bundle** e emite credenciais para os clientes dele, que consomem direto do registry. O bundle referencia skills por **canal**, não por versão fixa — assim corrigir uma skill chega a todos os destinatários sem reemitir uma única credencial, que é o que faz o modelo funcionar na prática. As credenciais de distribuição têm **prazo obrigatório** (diferente das internas): credencial de terceiro sem validade é a que ninguém lembra de revogar e sobrevive à relação comercial que a justificava. São revogáveis com efeito imediato, e o valor aparece uma única vez. Um cliente nunca alcança, revoga ou sequer detecta o bundle de outro.
- **`loopskills update`** (M19): atualiza uma skill instalada usando o **registry de origem** gravado na instalação — não o que estiver configurado agora, porque atualizar de outra fonte seria troca silenciosa de fornecedor. Por padrão o comando **mostra o que mudaria e não altera nada**; aplicar exige `--apply`. Uma skill é instrução executável para um agente, e sobrescrevê-la sem que ninguém veja a mudança é atualizar produção às cegas.
- **Canais e versões para quem consome** (M19, em andamento): as revisões passam a carregar versão semântica, e o registry recusa republicar uma versão existente ou publicar uma anterior à última — sem isso, pedir `^1.2.0` traria conteúdos diferentes conforme o dia. Canais (`stable`, `beta`, ou nomeados por você) são ponteiros para uma revisão: a revisão continua imutável, o ponteiro se move. **Promover é reversível** — o alvo anterior é guardado na mesma escrita, então voltar atrás é uma operação e não uma investigação, o que importa porque quem reverte costuma estar no meio de um incidente. E dá para voltar a avançar depois de reverter. Uma revisão referenciada por um canal é detectável antes de ser apagada, para que o ponteiro nunca aponte para o vazio.
- **`loopskills install`** (M18): baixa uma skill do registry e a instala em `.claude/skills/<nome>/` — o mesmo lugar onde os agentes já procuram, então a skill fica utilizável sem nenhuma configuração extra e visível também para outras ferramentas do ecossistema. **A integridade é verificada antes de qualquer escrita**: se o conteúdo não corresponder ao hash publicado, nada é gravado — verificar depois de extrair deixaria uma pasta parcial de conteúdo não confiável que um agente carregaria. Um nome de skill ou uma entrada do pacote que tentem escapar do diretório de instalação são recusados. Reinstalar substitui por completo, então arquivo removido numa revisão nova não sobrevive no disco. Cada instalação grava sua procedência (registry, revisão, hash, data). Fecha a lacuna em que o registry publicava skills que nenhum agente instalava.
- **Limite de requisições por cliente** (M17, em andamento): leitura e escrita têm orçamentos separados, porque não custam o mesmo — uma leitura é uma consulta, uma publicação enfileira trabalho, gera embedding e dispara webhook. Ao exceder, a resposta traz **`Retry-After`**: sem ele o cliente não sabe quando voltar, retenta na hora, e o limite viraria amplificador de carga em vez de contenção. O orçamento é por credencial, não por endereço de rede — o endereço costuma ser o gateway do cliente, e limitá-lo puniria todos os usuários dele pelo excesso de um. **Desligado por padrão**: um limite ativado por omissão, com número escolhido no escuro, derruba quem está usando o serviço corretamente. Monitoramento não é limitado.
- **Emissão de chaves de API por administradores** (M13): um administrador cunha credenciais para os membros do workspace, escolhendo as permissões de cada uma. O token aparece **uma única vez** na resposta — o servidor guarda apenas o hash, então um vazamento do banco não expõe credencial alguma. Não se emite chave para alguém mais privilegiado que você, nem para quem não é membro (respostas distintas de propósito: a segunda é quase sempre um `user_id` digitado errado, e tratá-la como falta de permissão faria o operador procurar o problema no lugar errado). Permissão desconhecida é recusada em vez de descartada em silêncio, que entregaria uma chave mais fraca que a pedida.
- **Administração de membros** (M13): rotas para listar, adicionar, mudar papel e remover pessoas do workspace, todas restritas a administradores. **Ninguém concede a outro um papel acima do próprio, nem altera quem é mais privilegiado** — o teto vale nos dois sentidos, e existe porque a alternativa seria o portão de administração ser decorativo. Quem não é membro é recusado mesmo apresentando credencial com permissão total: o papel vem da tabela de membros, não do token, senão um provedor de identidade externo decidiria quem manda dentro do workspace. Alvo inexistente responde **não encontrado** em vez de **proibido**, para não confirmar quem existe. Publicar continua governado pela permissão da credencial, não pelo papel — decisão registrada em ADR.
- **Membros de workspace com papéis** (M13, em andamento): `owner` ⊇ `admin` ⊇ `member`, com o papel na RELAÇÃO entre pessoa e workspace — a mesma pessoa pode ser dona de um e membro de outro. Quem não é membro não recebe papel nenhum: ausência nunca vira acesso. **Um workspace jamais fica sem dono**: demover ou remover o último `owner` é recusado, e duas tentativas simultâneas não conseguem burlar isso — a segunda espera a primeira e falha corretamente. Sem essa proteção o workspace ficaria órfão de forma terminal, porque promover alguém exige ser dono, e não haveria mais nenhum.
- **A porta da API fecha de verdade** (M12): as rotas de negócio passam a exigir credencial — sem ela, `401`. O cliente é determinado pela credencial apresentada, nunca pelo corpo ou por um cabeçalho, então dois tokens válidos de clientes diferentes enxergam acervos diferentes. **`/v1/health` e `/v1/version` continuam abertos de propósito**: atrás de credencial, "o serviço caiu" e "minha credencial está errada" viram a mesma resposta, e o painel de status perderia a capacidade de distinguir os dois. Instalações que hoje usam a API sem credencial **não quebram** — sem verificador configurado, o comportamento anterior permanece, e o `SECURITY.md` segue orientando a não expor o serviço assim.
- **Login por provedor externo e chave de primeiro acesso** (M12, em andamento): além das chaves da casa, o registry passa a aceitar tokens de um provedor OIDC (Keycloak, Auth0, Okta). O tipo do token é decidido pelo formato dele, sem tentar um e cair no outro — tentativa dupla cobraria latência de todo mundo e faria uma chave já revogada ser consultada no provedor externo. **Um token válido sem cliente declarado é recusado**: assumir o cliente compartilhado daria a um usuário de fora acesso ao acervo comum. A chave de primeiro acesso é de **uso único** — uma chave-mestra permanente em variável de ambiente é como esse recurso vira incidente meses depois —, e um palpite errado não a consome, para que ninguém consiga travar o primeiro acesso do operador. Sem configuração, nada é aceito.
- **Porteiro de autenticação** (M12, em andamento): o filtro que decide quem entra, com a ordem de respostas fixada por teste. Credencial ausente ou inválida responde **401** mesmo numa rota que exige permissão — responder "proibido" a quem não se identificou confirmaria que a rota existe e qual permissão ela pede, dando um mapa da API a quem não tem credencial. Só depois de identificado é que permissão insuficiente vira **403**. Se o serviço de verificação estiver fora do ar, a resposta é **503**: indisponível nunca degrada para liberado. Nenhuma resposta de erro repete o token nem o motivo interno da falha. A tabela permissão × operação é verificada célula a célula, incluindo os casos negativos.
- **Base de autenticação** (M12, em andamento): scopes de capacidade (`skills:read` · `write` · `publish` · `admin`) organizados em cadeia — publicar pressupõe escrever, escrever pressupõe ler —, o contrato de verificação de credencial, e o verificador de chaves de API. A chave é guardada apenas como hash: o valor original nunca é gravado nem usado como chave de busca, para não acabar em log de consulta. Chave revogada ou expirada deixa de valer imediatamente, mesmo com o segredo correto. Quando o serviço de verificação está fora do ar, a API responderá **indisponível** em vez de negar o acesso — negar confundiria "não sei" com "não vale", e esconderia a queda atrás de um erro de credencial. **As rotas ainda não estão protegidas**; isto é a fundação, e o `SECURITY.md` continua valendo até o M12 fechar.
- **Prova de isolamento em todas as rotas por identificador** (M11): a suíte agora percorre `GET/PATCH /v1/skills/{id}`, `GET /v1/skills/{id}/revisions`, `GET /v1/operations/{id}` e `GET/DELETE /v1/webhookEndpoints/{id}` e exige **404** — não 403 — quando o cliente é outro. O 403 diria que o recurso existe, e num registry multi-tenant isso já permite descobrir o que outro cliente publicou. Duas contraprovas acompanham cada caso: o dono continua acessando normalmente (um 404 para todos passaria nos testes de vazamento) e o `PATCH` recusado não altera o banco (um 404 que mesmo assim gravasse seria pior que um 200 honesto).
- Roadmap estendido com a **fase 3 — distribuição B2B2C (M18–M21)**: o modelo de plataforma, em que um desenvolvedor cliente publica skills e as distribui aos **clientes dele** — como um dev do Supabase entrega um app aos usuários finais. **M18** fecha a dívida nomeada pelo ADR 0005 (*hoje publicamos skills que nenhum agente instala*): `loopskills install` materializa a skill em `.claude/skills/<name>/`, o mesmo layout que os agentes já leem — interoperabilidade por disco, porque o `openskills` não tem cliente HTTP e não é nosso para mudar. **M19** dá ao consumidor uma referência estável (canais + semver resolvidos no servidor) em vez de um id de revisão. **M20** entrega o pedido: bundles curados pelo publisher e tokens delegados que **ele** emite e revoga, escopados a um bundle, com `404` (não `403`) para bundle alheio. **M21** responde o que o publisher vai perguntar no dia 1 — quem instalou o quê — e produz o número que decide se o payload sai do Postgres, fechando o laço com o gatilho do ADR 0005. Modelo de consumo **direto no nosso registry** (Supabase/Stripe Connect); espelho no publisher e bundle offline foram descartados por perderem revogação e telemetria. Prior art: o *virtual server* do `mcp-context-forge`. O item "marketplace público" **permanece** fora de escopo — distribuição privada não tem descoberta pública, moderação nem curadoria nossa, que eram as razões declaradas da exclusão.
- **`GET /v1/version`** — informa qual build está no ar: nome do pacote, versão, commit e horário do build. Sem autenticação, de propósito: atrás de credencial, "o serviço caiu" e "minha credencial está errada" produzem a mesma resposta, e quem monitora não consegue separar os dois. É o endpoint que o painel de status do LoopScaleCloud consome.
- **Isolamento entre inquilinos** (M11, em andamento): cada skill agora pertence a um *workspace*, e toda leitura e escrita é restrita ao workspace de quem chamou. O identificador da skill deixou de ser único globalmente e passou a ser único **por workspace** — antes, o primeiro cliente a registrar `deploy-helper` bloquearia esse nome para todos os outros, para sempre. O mesmo vale para a chave de idempotência de operações, que era global. Instalações existentes continuam funcionando sem mudança: tudo o que já estava gravado passou a pertencer ao workspace `default`, e operações em andamento no momento da atualização não são perdidas.
- **Integração contínua** (M10): o repositório passa a verificar todo PR e todo push no trunk. `ci` (build → lint → typecheck → testes, sem banco), `integration` (suítes contra Postgres real, mais uma execução diária), `security-sast` (semgrep OWASP + varredura de segredos), `actionlint` (valida os próprios workflows) e `publish` (imagem de container assinada, publicada só atrás dos gates). Antes disso não havia verificação automática alguma.
- **Imagem de container** publicável: `Dockerfile` multi-stage rodando como usuário não-root, com healthcheck em `/v1/health`. A imagem é escaneada por Trivy (CRITICAL/HIGH) e assinada com cosign antes de ir para o registry.
- **Prontidão para código aberto**: `LICENSE` (Apache-2.0), `NOTICE`, `SECURITY.md`, `CONTRIBUTING.md` e `CODE_OF_CONDUCT.md`. O `SECURITY.md` declara explicitamente que ainda não há autenticação nem isolamento entre inquilinos, e orienta a não expor a API à internet pública enquanto isso for verdade.
- **`pnpm db:migrate`** — aplica as migrations versionadas de forma não-interativa. O `db:push` existente pede confirmação no terminal e por isso não serve para automação.
- **`pnpm test:e2e`** — executa a categoria E2E (publicar → buscar → obter revisão) isoladamente, que o README já prometia e não era executável.
- Roadmap estendido com a **fase 2 — paridade com o LoopScale Architecture Standard (M10–M17)**: CI/CD e prontidão OSS, isolamento por workspace, autenticação (API keys + OIDC), RBAC e membros, visibilidade com catálogo público curado, servidor MCP, SDK de agente, e hardening com observabilidade. A referência normativa é o código do `loopmem`, cujo `docs/ARCHITECTURE.md` se declara padrão obrigatório de todo repo do ecossistema. Decisões em `knowledge-base/grills/loopmem-parity-roadmap-grill.md`.

### Changed
- **M6 (RBAC granular) e M8 (hardening + observabilidade) foram marcados `SUPERSEDED`** — entregues por M13 e M17 respectivamente, que adotam o modelo do `loopmem` em vez de implementação própria. Os milestones seguem no documento como histórico da intenção original; não trabalhe neles.
- Projeto renomeado de `loopscale-skillregistry` para `loopskills`: repositório GitHub agora é `getloopscale/loop-skills` e os pacotes do monorepo passam de `loopscale-skillregistry*` para `loopskills*` (`loopskills`, `loopskills-api`, `loopskills-cli`). A URL antiga do repositório continua redirecionando, mas atualize seus remotes. O binário do CLI (`loopskills`) e as variáveis de ambiente (`LOOPSKILLS_*`) não mudam.

### Deprecated

### Removed

### Fixed
- **O formato entregue aos agentes estava errado, e só apareceu ao usar o SDK de verdade** (M7): o provedor produzia skills com `source` e `version` — campos que o LoopZero **descarta** — e **sem `instructions`**, que é o corpo da skill. O SDK aceitava o objeto sem reclamar e devolvia uma skill **oca**: o agente a carregava e não tinha o que executar. Falha silenciosa, do tipo que compila, passa e não funciona. A descrição de referência que usávamos estava desatualizada em relação ao SDK publicado; agora o formato é o real, verificado construindo uma skill contra a biblioteca instalada. Quando o corpo não vem do servidor, o texto **diz isso** em vez de ficar vazio — uma skill sem corpo e sem explicação deixa o agente sem saber por que nada acontece.
- **Instalação limpa voltou a falhar por lockfile desatualizado — três vezes.** Um pacote ou dependência entrou sem que o `pnpm-lock.yaml` fosse commitado junto, e com `--frozen-lockfile` o CI reprova. A terceira ocorrência aconteceu **no commit seguinte** ao que registrou a segunda e prescreveu a disciplina de "commitar os dois juntos" — a nota escrita não impediu a repetição, e apresentá-la como contramedida seria descrever o que se pretendia, não o que funciona. O que de fato detecta é o `--frozen-lockfile` do CI, presente nos quatro workflows; o que falta é o sinal chegar antes do push, e isso continua em aberto. Não foi acrescentado hook local: `.git/hooks/` não é versionado, então protegeria uma máquina só, dando aparência de guarda do time. **Verificar em checkout limpo, não no diretório de trabalho:** com `node_modules` já instalado o `pnpm install --frozen-lockfile` responde `Already up to date` e **passa** — a checagem só reprova a partir de `git archive HEAD` para um diretório vazio, que é o que o CI faz.
- **O verificador de workflows reprovou um workflow nosso** — o de publicação no npm subiu sem teto de tempo, violando um invariante escrito neste mesmo projeto: todo job declara limite explícito, abaixo do padrão de seis horas. Sem teto, uma publicação travada seguraria um executor por todo esse tempo. Corrigido; serve de prova de que o verificador vale para quem o escreveu, não só para contribuição externa.
- **O verificador de qualidade reprovava o projeto inteiro por engano.** A auditoria acusava todo import entre pacotes do próprio monorepo (`loopskills`, `loopskills-api`, `loopskills-cli`) como "pacote inexistente", porque procurava cada um no registro público do npm — onde eles nunca estiveram, por serem resolvidos internamente. Eram 39 reprovações sobre código correto, o bastante para travar qualquer release. A auditoria agora reconhece os pacotes do próprio repositório. Um alarme falso que bloqueia entrega é pior que alarme nenhum: ensina o time a ignorar o verificador.
- **O serviço subia sem as tabelas do banco.** Contra um banco novo, o container ficava de pé e respondia `200` em `/v1/health`, mas qualquer operação real — listar skills, publicar, buscar — falhava com erro interno, porque nenhum passo criava o schema. Agora a imagem aplica as próprias migrations ao iniciar: subir o container é tudo o que você precisa fazer. Aplicações simultâneas são serializadas, então várias réplicas podem iniciar juntas contra um banco vazio sem corromper o schema nem entrar em ciclo de reinício. `/v1/health` continua deliberadamente independente do banco — ele responde "o processo está vivo", não "o banco está de pé", para que uma indisponibilidade momentânea do Postgres não derrube o container.

### Security
- **A busca vazava skills entre clientes.** Os dados já eram isolados por workspace, mas a rota de **descoberta** não: buscar pelo texto de uma skill de outro cliente a trazia no resultado — e um workspace que nem existe recebia o catálogo inteiro. Quem publicava uma skill privada tinha o nome, a descrição e o conteúdo dela expostos a qualquer outro cliente que buscasse pelos termos certos. Corrigido: a busca agora é construída **atrelada ao cliente**, e não existe caminho de código que produza uma busca sem dono. Um segundo problema, invisível até acontecer, foi fechado junto: desde que o identificador da skill passou a ser único por workspace (e não global), a junção entre a skill e seu índice vetorial podia casar a skill de um cliente com o vetor de outro que tivesse escolhido o mesmo identificador. Cobertos por testes contra Postgres real que reprovam se o vazamento voltar.
- **Assinaturas de webhook não eram isoladas por cliente.** O componente que gerencia endpoints e entregas de webhook lia e gravava sem restringir ao workspace de quem chamou — 18 operações afetadas. Um cliente poderia listar, consultar e remover endpoints de outro. Corrigido junto com o isolamento de M11.

### Fixed
- **A API não gerava build de produção.** O pacote `loopskills-api` declarava um passo de build que na verdade só fazia checagem de tipos — nenhum JavaScript era emitido, e o servidor só rodava a partir do TypeScript, via `tsx`. Agora emite `dist/`, e a imagem de container executa JavaScript compilado.
- **Instalação limpa falhava.** O `pnpm-workspace.yaml` carregava um marcador de template nunca preenchido (`allowBuilds: esbuild: set this to true or false`), commitado desde o primeiro milestone. Em qualquer ambiente sem `node_modules` pré-existente — inclusive o build da imagem — `pnpm install` abortava.
- **Suíte de integração deixava resíduo entre testes.** A limpeza entre casos apagava as tabelas de domínio mas não os trabalhos pendentes na fila; um teste consumia o trabalho enfileirado pelo anterior. Medido: 200 trabalhos acumulados numa única execução.
- **Esperas dos testes de webhook eram menores que o tempo real de retentativa.** O orçamento era de 10s, enquanto a política de retentativa soma 14s (2s + 4s + 8s) mais o intervalo de sondagem — os testes falhavam por corrida perdida, não por defeito do produto.
- `/code-quality` audit no longer walks `knowledge-base/references/` (cloned third-party reference repos): the skip-list used `referencia` (PT) instead of the real directory name `references` (EN), so the symbol-fabrication detector parsed foreign files — wasting time/RAM and producing a spurious `FAIL_HARD` that blocked `/review`. Now the references zone is correctly skipped, with a behavioral regression test. (#37)

### Security

## [0.7.1] - 2026-06-24

### Changed
- `Clock` (wall-clock `now(): Date`) consolidado num módulo único `api/server/time/clock.ts`, reusado pelos 3 webhook workers (DRY); o clock de latência do retrieve (`now(): number` monotônico) fica interno e renomeado para evitar confusão (#10)


### Removed
- Dependências mortas removidas: `@paralleldrive/cuid2` do `core` (não usado lá; o `api` usa+declara) e `zod` do `api` (os schemas vêm via `loopscale-skillregistry/contract`); export morto `realClock` (#10)


### Security
- O scrubbing do logger passa a recursar em valores-objeto (um segredo aninhado num campo, ex. `{ context: { authorization } }`, agora também é redigido); arrays/Date/null preservados (#10)
- O logger é fire-and-forget: um campo patológico (referência circular, BigInt, `toJSON` que lança) NUNCA derruba o caller — emite uma linha mínima segura com `log_serialization_error` em vez de propagar (#10)

## [0.7.0] - 2026-06-24

### Added
- Roadmap amended: added M9 — Fechar todos os gaps do cross-validation (engenharia) (`/roadmap-feature close-all-gaps`)
- M9: CLI `loopskills` ganha `init --registry <url> [--auth <token>]` (grava `.loopscaleskillrc` local, 0600, nunca imprime o auth) e comandos de leitura `get`/`list`/`status`/`revisions` que espelham a API HTTP; `registry`/`auth` caem para a config quando a flag é omitida (flags ganham); exit codes scriptáveis (0/1/2) (#9)
- M9: taxonomia semântica de test markers (`[slow]`/`[live]`/`[integration]`) por prefixo de nome + regex canônica de seleção (`vitest -t`), documentada em `rules/testing.md § 7` e fixada por teste; permite runs rápidos seletivos no CI sem plugin (#9)
- M9: seleção de embedder vira um registry ordenado `{name, detect, create}` (OCP) — adicionar um provider é adicionar uma entrada, sem editar `selectEmbedder`; comportamento atual (openai/stub) preservado; 3º provider deferido por YAGNI (ADR-3) (#9)
- M9: rastreabilidade ponta-a-ponta — um `trace_id` (W3C `traceparent`-compatível) é originado na fronteira HTTP (ou gerado quando ausente/malformado) e propagado por operação → job → webhook, logado em cada salto e persistido na delivery row (sobrevive ao re-enqueue do reconciler). Seam mínimo (`node:crypto`, sem SDK OpenTelemetry — o M8 adota e adiciona exporters) (#9)


### Changed
- M9: backoff de entrega de webhook agora é uma política explícita (`WEBHOOK_DELIVERY_BACKOFF`: exponencial + full jitter, base 2s, cap 5min, 5 tentativas) com função pura testável (`computeBackoff`), em vez de números mágicos inline; o pg-boss aplica o exponencial derivado da política (#9)
- Template de instalação (`.claude/settings.json`): `permissions.defaultMode` passa a `bypassPermissions` e `pnpm`/`npm`/`npx`/`pnpx`/`yarn`/`node`/`corepack` movidos de `ask` para `allow` (lista `ask` esvaziada) — Claude Code deixa de pedir confirmação por padrão; os `deny` destrutivos (rm -rf de paths de sistema, sudo, git checkout/reset --hard/push --force/rebase -i, leitura de `.env`/secrets) permanecem como guarda-corpo


### Fixed
- `/discover-plan-confidence`: threshold parser read the wrong delimiter (`|`) so every discovery plan scored `INVALID` regardless of quality; now reads the documented `KEY = VALUE` band format (ADR 0001) (#8)


### Security
- M9: o logger estruturado passa a redigir valores de chaves sensíveis (authorization/password/token/secret e sufixos `_token`/`_secret`/`_key`/`_password`) antes de emitir — segredos nunca vazam para os logs (#9)

## [0.6.0] - 2026-06-23

### Added
- M5: orquestrador único `validateSkillPayload` no `core` — os 4 checks de skill (zip-safety →
  frontmatter LoopZero → secret scan) em uma fonte de verdade compartilhada pelo servidor e pela
  CLI; resultado estruturado por regra (DRY — sem divergência) (#8)
- M5: CLI de dev `loopskills` (`loopscale-skillregistry-cli`) — `validate <path>` valida a skill
  localmente com os MESMOS checks do servidor (mesmos adapters yauzl/secretlint via subpath leve) e
  imprime erros por regra; `publish <path> --registry <url> --skill-id <id>` valida → empacota (yazl)
  → publica reusando a API Create/Update (POST novo / PATCH existente). Args via `node:util parseArgs`
  (sem dep de arg-parser); exit codes scriptáveis (#8)


### Changed
- M5: a fronteira do servidor (`POST`/`PATCH /v1/skills`) passa a delegar a validação ao
  `validateSkillPayload` do `core` em vez de orquestrar os checks inline (mesmo comportamento/códigos
  de erro 400; elimina duplicação de lógica) (#8)

## [0.5.0] - 2026-06-23

### Added
- M4: índice de busca lexical — coluna `skills.search_text` (name + description + corpo SKILL.md
  corrente, mantida sincronamente nas 3 vias de escrita) + coluna gerada `search_tsv` (tsvector
  `english`) com índice GIN para Full-Text Search do Postgres (#7)
- M4: porta `SkillRetriever` (DIP) com adapters vector (cosine pgvector da revisão corrente, guard
  de dimensão), keyword (FTS recall-friendly: lexemas OR-ados via `to_tsquery` + `ts_rank`,
  seguro contra input livre) e hybrid (fusão RRF k=60 calibration-free sobre pool profundo,
  degradação graciosa de qualquer um dos lados); `ParamBuilder` para binding `$N` seguro (#7)
- M4: endpoint `GET /v1/skills:retrieve?query=...&topK=...&strategy=...` — busca híbrida (default)
  com `score` explícito por resultado e `trace_id`; dispatcher por strategy (vector/keyword/hybrid);
  métrica `retrieve` (latency_ms + top_score) instrumentada no caminho (north-star) (#7)
- M4: conjunto de avaliação interno versionado (`eval/dataset.json` + `eval/run-recall.ts`) —
  **Recall@5 ≥ 0.85** e retrieve **p95 < 200ms** medidos e reproduzíveis em teste de integração
  (recall via componente FTS lexical com stub embedder; OpenAI adiciona recall semântico) (#7)

## [0.4.0] - 2026-06-23

### Added
- M3: porta `EmbeddingProvider` (DIP) com adapters `stub` (determinístico, SHA-256 seeded +
  L2-normalizado, offline) e `openai` (SDK; `local` = mesmo adapter com `OPENAI_BASE_URL`);
  dimensão pinada em 1536 com guard fail-fast (`assertEmbeddingDim`) (#6)
- M3: schema pgvector — coluna `vector(1536)` + tabela `embeddings` (por revisão; unique
  `(revision_id, provider, model)`; índice HNSW cosine) + coluna `skill_revisions.skill_md`
  (fonte do embedding capturada no ingest); extensão `vector` no bootstrap da migração (#6)
- M3: geração e indexação assíncrona de embeddings — seleção de provider por env (`OPENAI_API_KEY`
  → openai com `OPENAI_BASE_URL` opcional; senão stub) com guard de dimensão (boot no stub +
  por embedding no worker); job `embed_skill` chaveado por revisão (cada revisão embeddada
  exatamente uma vez; update nunca dedupa contra a revisão anterior) disparado no terminal ACTIVE
  de create/update; embed worker gera `name+description+corpo`, valida a dimensão (fail-fast) e
  faz upsert idempotente (`ON CONFLICT (revision_id, provider, model) DO NOTHING`); dead-letter
  observável para embeds esgotados; busca por similaridade cosseno consultável (#6)

## [0.3.0] - 2026-06-23

### Added
- M2: ciclo de vida explícito de operações LRO (`CREATING`/`UPDATING`/`DELETING` →
  `ACTIVE`/`FAILED`) com idempotência via header `Idempotency-Key` e classificação de
  retry (regra de negócio = sem retry → `FAILED`; transiente = retry com backoff) (#5)
- M2: primitivos de segurança de webhook — SSRF guard (`assertPublicUrl`: bloqueia
  schemes não-http(s), IPs privados/loopback/link-local/metadata, com resolução DNS),
  assinatura HMAC-SHA256 (esquema Inngest `t=<ts>&s=<hex>`, janela de replay ±5min) e
  sender HTTP (timeout + `redirect: manual`) (#5)
- M2: CRUD de webhook endpoints (`/v1/webhookEndpoints`) — segredo HMAC gerado pelo
  servidor e retornado uma única vez na criação; URL validada via SSRF guard antes de
  persistir; filtro opcional por `event_types` (#5)
- M2: pipeline de entrega de webhooks com garantias — fan-out transacional via outbox,
  worker de entrega com classificação de retry (2xx=entregue / 3xx-4xx=falha permanente /
  5xx=retry com backoff → dead-letter), reconciler de órfãos via `FOR UPDATE SKIP LOCKED`
  e dedup por `singletonKey` (entrega at-least-once com idempotência terminal) (#5)

## [0.2.0] - 2026-06-23

### Added
- M1: parser de frontmatter `SKILL.md` compatível com o LoopZero (lib `yaml`/eemeli; campos
  obrigatórios name+description; limites AgentSkills; preserva campos desconhecidos) (#4)
- M1: validação rígida de payload zip via `yauzl` (limites, path traversal, symlink, ratio,
  profundidade, duplicados, `SKILL.md` na raiz) — zip-bomb safe (guardas por metadados) (#4)
- M1: secret scan do payload via `secretlint` (preset-recommend, in-memory; nunca expõe o valor) (#4)
- M1: revisões imutáveis de skill (`skill_revisions` com payload bytea + content_hash sha256 +
  frontmatter jsonb); `skills.latest_revision_id` aponta para a corrente (#4)
- M1: CRUD completo — `POST /v1/skills` (ingere+valida payload na fronteira),
  `GET /v1/skills/{id}`, `GET /v1/skills` (paginado por keyset), `PATCH /v1/skills/{id}`
  (updateMask; nova revisão quando há payload), `DELETE /v1/skills/{id}` + reserva de skillId
  com janela configurável (`LOOPSKILLS_ID_RESERVATION_HOURS`), `GET .../revisions[/{id}]` (#4)


### Changed
- M1: parser YAML do frontmatter usa `yaml` (eemeli, ISC) em vez de `gray-matter` — este fixa
  `js-yaml` 3.x, afetado pela CVE GHSA-h67p-54hq-rp68 (DoS quadrático), sem upgrade seguro (#4)


### Fixed
- M1: um `skillId` deletado pode ser recriado após a janela de reserva expirar (o tombstone
  expirado é purgado atomicamente no create) — corrige bug encontrado no `/review` que tornava
  ids permanentemente irreutilizáveis (#4)
- M1: índice em `skill_revisions(skill_id, create_time desc)` evita seq-scan no list de revisões (#4)


### Security
- M1: `POST`/`PATCH /v1/skills` rejeita corpo acima do limite com `413` (guarda de DoS de
  memória; configurável via `LOOPSKILLS_MAX_BODY_BYTES`) (#4)

## [0.1.0] - 2026-06-22

### Added
- Documento de Requisitos de Produto inicial (`PRD.md`) definindo escopo, modelo de
  domínio, decisões de arquitetura e plano de releases do LoopScale Skill Registry (#1)
- `README.md` com visão geral, stack, arquitetura e guia de início (#1)
- `ROADMAP.md` macro com 9 milestones (M0-M8), foco em superar o Google Skill Registry
  e integrar ao LoopZero; critério de V1 (Recall@5 ≥ 0.85, p95 < 200ms, dogfood real) (#2)
- Baseline competitivo do Google Skill Registry em
  `knowledge-base/discoveries/google-skill-registry-baseline.md` (deep scraping) (#2)
- Catálogo de 7 referências SOTA clonadas em `knowledge-base/references/` + índice em
  `knowledge-base/references-catalog.md`; grill em `knowledge-base/grills/` (#2)
- **M0 — Walking skeleton:** monorepo pnpm (`loopscale-skillregistry` + `loopscale-skillregistry-api`)
  em TS strict com `GET /v1/health`, `POST /v1/skills` (LRO via pg-boss), `GET /v1/operations/{id}`,
  `GET /v1/skills/{id}`, persistência PostgreSQL + Drizzle (migrations), worker de `create_skill`
  com máquina de estados de operação e graceful shutdown ordenado (server→queue→pool), validado
  por teste E2E criar→aguardar→obter contra Postgres real (#3)


### Fixed
- M0: criação de skill com `skillId` duplicado sob concorrência resolve de forma determinística
  (exatamente uma skill criada; demais operações concluem como `failed`) — endurecido após
  `/review` com teste E2E de concorrência (#3)
- M0: falha ao enfileirar a operação marca-a imediatamente como `failed` em vez de deixá-la
  presa em `CREATING` (#3)

