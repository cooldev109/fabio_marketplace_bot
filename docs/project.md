# Fabio — Plataforma de Atendimento com IA + WhatsApp

> Registro da negociação e do alinhamento técnico com o cliente.
> **Nota:** a chave de API da Anthropic enviada pelo cliente no chat foi **redigida** deste documento. Ver seção "Credenciais".

---

## 1. Requisito original do projeto (cliente)

Estamos buscando um freelancer ou equipe para desenvolver uma plataforma robusta de atendimento ao cliente, incorporando inteligência artificial e integração com WhatsApp. O projeto abrange diversas jornadas do usuário, desde a implantação inicial até a melhoria contínua do sistema. Abaixo, detalhamos as principais funcionalidades e requisitos:

### Jornada de Implantação
O gestor deverá ser capaz de criar uma organização, selecionar um plano de serviço, conectar a plataforma ao WhatsApp ou instalar um widget em seu site. A plataforma deve permitir a seleção de um template de agente, realizar a extração e organização de conteúdo, identificar possíveis lacunas no conhecimento e apresentar uma lista de intenções cobertas pelo agente. Antes da publicação, o cliente precisará executar cenários de teste e revisar as regras de transferências, privacidade e ações permitidas. O processo de onboarding deve culminar com um score de prontidão, indicando a cobertura do conhecimento, testes aprovados, riscos pendentes, integrações ativas e uma estimativa inicial de consumo. A meta é permitir que um primeiro agente seguro seja alocado em produção no mesmo dia para casos simples.

### Jornada de Atendimento Automatizado
A plataforma deve ser capaz de identificar o cliente e sua intenção, recuperar informações autorizadas e decidir a melhor ação: responder, solicitar dados adicionais, executar uma ação específica ou transferir para um atendente humano. Cada resposta gerada pelo sistema deverá registrar a fonte consultada, a versão do agente utilizada, o nível de confiança da resposta, o custo associado e as ferramentas acionadas. Ações sensíveis exigirão confirmação explícita do usuário e, em alguns casos, autenticação adicional.

### Jornada de Atendimento Humano
Quando houver uma transferência, o atendente humano deverá receber a conversa com o contexto completo, eliminando a necessidade de solicitar informações já fornecidas pelo cliente. Após o encerramento do atendimento, o sistema registrará o motivo da interação, o resultado alcançado, um resumo da conversa, a qualidade do atendimento e oportunidades de atualização da base de conhecimento.

### Jornada de Melhoria Contínua
O supervisor terá acesso a ferramentas para revisar transferências, avaliações negativas, contatos não resolvidos e respostas sem fonte clara. A inteligência artificial da plataforma agrupará falhas semelhantes e sugerirá novos conteúdos ou fluxos de conversação para otimização. Antes de publicar qualquer alteração, o supervisor poderá reexecutar conversas históricas para verificar se a nova versão melhorou o desempenho no cenário alvo sem degradar outros cenários existentes.

---

## 2. Proposta enviada

**Olá Fabio,**

A maioria das plataformas de atendimento com IA falha no mesmo ponto: o bot responde rápido mas responde errado, e quando transfere para o humano, o cliente precisa repetir tudo do zero. O diferencial do que vocês desenharam é o ciclo completo, e construir isso bem é o que separa uma ferramenta de verdade de mais um chatbot com painel bonito.

Trabalho com agentes de IA conversacionais, integração com WhatsApp e sistemas de atendimento há anos. No último projeto, o agente resolvia mais de 70% das conversações sem intervenção humana, com cada resposta registrando fonte e nível de confiança. A parte que mais impactou foi o loop de melhoria: o supervisor revia as transferências, a IA sugeria novos conteúdos, e a cobertura do agente crescia semana a semana sem precisar reescrever fluxos.

**Como eu enxergo o projeto:**

**1. Implantação e atendimento automatizado**
- Onboarding guiado com score de prontidão, primeiro agente seguro em produção no mesmo dia
- Templates com extração de conteúdo, identificação de lacunas e intenções cobertas
- Cada resposta com fonte rastreável, confiança e custo, com confirmação em ações sensíveis

**2. Atendimento humano e transferência**
- Transferência com contexto completo, sem o cliente repetir nada
- Encerramento com resumo, motivo e oportunidades de melhoria na base
- WhatsApp Cloud API oficial, widget próprio e multi-tenant com isolamento de dados

**3. Melhoria contínua**
- IA que agrupa falhas por padrão e sugere novos conteúdos e fluxos
- Reexecução de conversas históricas antes de publicar qualquer alteração
- O agente evolui sozinho em vez de depender de reescrita manual

**Sobre as ferramentas:**
Node.js com filas no backend e React no frontend. PostgreSQL e base vetorial para busca semântica. Docker, CI/CD e controle de custo de IA por organização.

O risco é tentar entregar tudo de uma vez. Começo pelo atendimento automatizado com WhatsApp e o onboarding básico, funcionando com um cliente piloto real. Depois entro com o atendimento humano, e por último o loop de melhoria, que precisa de dados reais para fazer sentido.

Duas perguntas: vocês já têm base de conhecimento estruturada ou o conteúdo vai ser extraído de fontes diversas? E o MVP começa só com WhatsApp e widget, ou já precisa de outros canais?

Vamos conversar sobre o MVP?

**Brian Le**

---

## 3. Transcrição da conversa

### Multi-tenant e onboarding self-service

**Cliente:** A ideia é fazer uma plataforma Multi-tenant, seria uma aplicação de assinatura. Você consegue visualizar um fluxo de configuração intuitivo para que o usuário consiga treinar e dar contexto para o agente de IA sem que precise de alguém guiando a implantação?

**Eu:** Claro, é possível.

**Cliente:** E você já trabalhou em algum projeto em que o agente IA precisaria fazer a consulta em um catálogo de larga escala, exemplo 10.000 SKU?

**Eu:** Sim, já trabalhei.

### Agente de vendas sobre catálogo de larga escala

**Cliente:** Gostaria de entender como e se seria possível treinar um agente para vender produtos, pois atualmente a maioria dos serviços de IA são voltados ao suporte e prestação de serviços.

**Eu:** E é justamente onde a maioria das implementações quebra: jogam o catálogo inteiro numa base vetorial e esperam que o modelo acerte.

O que funciona é o agente tratar o catálogo como **ferramenta, não como memória**:

- **Consulta híbrida.** Filtro estruturado no banco (categoria, atributo, faixa de preço, disponibilidade) combinado com busca semântica só na parte descritiva, pra quando o cliente fala de forma vaga: "algo pra sala pequena e clara".
- **Preço e estoque nunca ficam embutidos no índice.** São lidos ao vivo na hora da resposta, senão o agente promete o que não existe mais.
- **Sincronização por feed ou API** com atualização incremental, sem reindexar tudo a cada mudança.
- **Desambiguação.** Quando a consulta retorna muitos resultados, o agente pergunta o que falta em vez de chutar. Quando retorna zero, oferece o mais próximo e deixa claro que é aproximação.

E cada recomendação registra qual SKU foi consultado, então dá pra auditar depois por que o agente sugeriu aquilo.

**Cliente:** O que exatamente é o feed que você mencionou?

**Eu:** Feed é o catálogo publicado num formato que a plataforma consegue ler sozinha. Na prática é um arquivo ou uma URL que a loja expõe com a lista completa de produtos: SKU, nome, descrição, atributos, preço, estoque, imagem, link. Geralmente em CSV, XML ou JSON.

Quase toda plataforma de e-commerce já gera isso nativamente, porque é o mesmo arquivo que alimenta o Google Shopping.

Por que isso importa: num modelo de assinatura você não pode fazer integração customizada pra cada cliente novo. O cara cola a URL do feed dele no onboarding e o agente já nasce sabendo o catálogo. É isso que torna o self-service possível.

Só tem um detalhe importante: o feed alimenta o que é **estável** — descrição e atributo — que vira índice de busca. Preço e estoque a gente consulta **ao vivo** na API, na hora da resposta.

Quem não tem feed nem API ainda consegue começar com planilha importada, mas aí é plano B.

**Cliente:** Imagino que isso seja excelente para treinar o modelo inicialmente, mas em casos de uso em que o produto não possui mais saldo de estoque o catálogo de feed consegue sinalizar? Ah sim, já respondeu acima. Quais APIs para consulta de saldo e preço você considera essenciais para o MVP? O mundo ideal seria uma para integrar com todos sistemas de gestão de produtos, mas entendo que isso não é realidade.

### Camada de adaptadores — ponto de contato único

**Eu:** Antes de escolher quais, uma decisão de arquitetura que economiza muito tempo depois: não dá pra sair integrando uma API por vez.

**Cliente:** Não entendi. Qual seria a decisão de arquitetura que você mencionou?

**Eu:** Foi mal, fui técnico demais. Deixa eu simplificar.

Cada loja fala uma língua. Shopify de um jeito, Nuvemshop de outro, Bling de outro. Se o agente tiver que aprender cada uma delas, toda plataforma nova vira mexer no cérebro dele, e aí cada cliente novo vira um projeto.

O certo é o agente falar **uma língua só**: "qual o preço e o saldo do SKU X?" — e ter um tradutor pra cada plataforma no meio do caminho. Tipo adaptador de tomada: o aparelho é sempre o mesmo, só muda o plugue.

Aí suportar uma loja nova é escrever um tradutor novo, uns dias de trabalho, sem tocar no resto.

**Cliente:** Seria como estabelecer um ponto de contato em comum para todas fontes de consulta? Nesse caso o agente faz a consulta em um único ponto em vez de 5 por exemplo.

**Eu:** Exatamente isso. Você resumiu melhor do que eu.

E o bom é que a ideia não serve só pra catálogo. Vale pra qualquer fonte que o agente precise consultar: status de pedido, dados do cliente no CRM, base de conhecimento, sistema próprio do lojista. O agente sempre pergunta do mesmo jeito, e cada fonte entra por trás desse mesmo ponto de contato.

**Cliente:** Muito interessante.

**Eu:** Na prática é isso que sustenta o modelo de assinatura. O produto não cresce em complexidade a cada cliente novo, ele só ganha mais um tradutor. É a parte que quase ninguém pensa antes e todo mundo paga caro depois.

### Enriquecimento de catálogo

**Cliente:** Você acha que faz sentido implementar um fluxo de refinamento da modelagem do produto para contextualizar a IA, ou feed e API suprem a necessidade? Estou pensando no caso de uso em que o cliente possui um catálogo de produtos "pobre em informações", tanto estruturais quanto semânticas.

**Eu:** Faz muito sentido, e essa é a pergunta mais importante que você me fez até agora. Feed e API não suprem.

**Cliente:** Nesse caso o modelo não consegue trabalhar com os produtos com eficiência né? Sem classificação de marcas, tags etc para filtros e sem descrições semânticas também.

**Eu:** Você está certo, e prefiro ser honesto: catálogo ruim é o maior limitador de qualidade que existe. Pesa mais do que a escolha do modelo. Nenhuma IA inventa informação que não está em lugar nenhum.

**Cliente:** Você consegue visualizar alguma forma de estabelecer esse catálogo rico? É possível fazer algo genérico o suficiente para ser abrangente e manter a qualidade?

**Eu:** Consigo. E o pulo do gato é **não transformar isso em tarefa pro lojista fazer antes de começar**. Se depender dele preencher planilha, não acontece.

A plataforma que tem que fazer o trabalho pesado. Ela varre tudo que já existe: o feed, a página do produto, a foto, as avaliações dos clientes. Só isso já preenche bastante coisa. E aí a IA monta a ficha com o que o catálogo nunca tem: pra que serve, pra quem, quando não serve. Que é justamente o que o cliente pergunta.

O lojista entra só pra revisar, e **por categoria, não produto a produto**. Corrige uma vez e vale pros 300 itens.

Depois sobra a parte que nenhum sistema tem, porque mora na cabeça dele: o que substitui o quê quando esgota, o que combina, por que o caro vale mais, o que dizer quando o cara acha caro. Isso é o que vende.

E o jeito de tirar isso dele não é formulário, é conversa: a plataforma pergunta, ele responde escrevendo ou até falando, e a IA estrutura. Aí o catálogo vai enriquecendo sozinho com as perguntas reais que chegam.

**Resumindo: catálogo rico não é pré-requisito, é consequência do uso.**

### Os 70% — contexto do resultado anterior

**Cliente:** Deu pra pegar a essência. Na proposta você mencionou um projeto que resolvia mais de 70% das requisições sem intervenção humana. Qual é o contexto desse projeto? É algo que posso almejar também ou seriam resultados para treinamento de setores nichados?

**Eu:** Foi um SaaS de agendamento, multi-tenant, atendendo vários tipos de negócio: restaurante, barbearia, estética, esse perfil. Cada estabelecimento assinava, conectava o próprio WhatsApp e ganhava um agente próprio. Ou seja, bem parecido com o modelo que você quer montar.

Os 70% vieram daí. E funcionou por dois motivos bem específicos:

1. **O conjunto de perguntas era fechado.** Agendar, remarcar, cancelar, que horário tem, quanto custa, onde fica. Uma dúzia de intenções cobria quase tudo que chegava.
2. **O agente não só respondia, ele agia.** Tinha acesso à agenda de verdade, então marcava o horário na hora. Conversa que termina em ação resolve. Conversa que termina em informação só empurra o problema.

Agora, sendo honesto com você: agendamento é mais fácil que venda por catálogo. A agenda já nasce estruturada — tem horário, duração, profissional, serviço. Não tem ambiguidade. Já 10 mil SKUs com descrição ruim é exatamente o oposto disso, que é justamente o problema que você levantou antes.

Então eu não te prometo 70% de venda autônoma no dia um. Quem prometer isso tá chutando.

O que transporta direto do outro projeto é a **arquitetura**: multi-tenant, cada cliente se conectando sozinho, o mesmo ponto de contato único pras fontes de dado, o agente com ferramenta pra agir e o loop de melhoria em cima das conversas reais.

E o que dá pra almejar, na prática: na parte de **suporte** da sua plataforma, patamar parecido e rápido, porque é o mesmo tipo de problema. Na parte de **venda**, começa mais baixo e sobe conforme o catálogo enriquece e o agente aprende com o que os clientes realmente perguntam.

### Perfil de cliente e comportamento

**Cliente:** E se a gente moldasse um perfil de cliente com o histórico de pedidos, você acha que isso pode melhorar a assertividade do agente? Algo como estabelecer um perfil de comportamento para correlacionar com padrões já identificados no histórico de relacionamento do comércio com o cliente. Pra ser honesto, esse era pra ser meu objetivo final de otimização da plataforma. Minha lógica é a seguinte: se o problema do agente é contexto, então a plataforma deveria coletar o contexto histórico e utilizar isso como recurso para aumentar a conversão e outras estratégias comerciais como upsell e leve mais pague menos.

**Eu:** Obrigado, isso significa que podemos começar este projeto juntos?

**Cliente:** Acredito que sim, você parece ser o cara certo. Meu objetivo é alinhar as expectativas. Podemos incluir o que discutimos sobre os produtos no escopo?

**Eu:** Sim, claro.

### Prazo

**Cliente:** Show, e quanto ao prazo de entrega?

**Eu:** Acho que vai levar de **6 a 8 semanas**. Se for tão urgente, posso reduzir o prazo, mas acho que 6 a 8 semanas são necessárias para um bom resultado.

**Cliente:** Acha que precisamos alinhar mais alguma coisa?

**Eu:** Você é realmente profissional, está se referindo ao orçamento implicitamente? Acho que quase todos os requisitos estão alinhados, exceto o dia de início do projeto.

### Editor de fluxo — por que não

**Cliente:** Estava pensando em implementar a configuração do fluxo de atendimento de forma que o usuário não precise de muito conhecimento técnico. Você acha que esse estilo é adequado ou existe algum padrão melhor, considerando que você tem experiência em softwares de atendimento? *(anexo: image.png — editor de fluxo com nós e setas)* A ideia é criar o menor número de objeções para o cliente, quero que ele faça a configuração da forma mais intuitiva possível.

**Eu:** Vou ser direto: essa tela é justamente o oposto do que você acabou de me dizer que quer.

Repara no que tá desenhado aí. Enviar mensagem, checar horário, pedir pra escolher uma opção, confirmar horário, falar com o comercial, status esperando, finalizar. Cada caixinha existe porque o bot não entende o que a pessoa escreveu. Alguém teve que desenhar todos os caminhos possíveis na mão.

Duas consequências disso, e as duas são ruins pra você:

- **Do lado do cliente final**, aquilo vira menu de telefone. Digite 1, digite 2. É exatamente a experiência que todo mundo odeia, e é o motivo de as pessoas mandarem "quero falar com um humano" na primeira mensagem.
- **Do lado do lojista**, é a maior objeção possível. Você abre uma tela em branco com nós e setas e pede pra um dono de loja de autopeças montar uma árvore de decisão. Parece fácil, mas é programação com o mouse. Ele trava na segunda bifurcação e nunca mais volta.

A ferramenta não é mal feita, ela só foi desenhada pra uma época em que o bot era burro. Você tá construindo numa época em que ele não é.

**Cliente:** Perfeito, acabei concordando com você.

### Comunicação

**Cliente:** Pude notar que não falamos o mesmo idioma, então não é viável agendar reuniões. Como devemos manter o contato e como funciona a minha visualização do progresso do projeto?

**Eu:** Já discutimos os detalhes do projeto por chat com sucesso (pelo menos na minha opinião), então não acho que haja com o que se preocupar em relação à comunicação. Tenho trabalhado com sucesso com muitos clientes brasileiros e espanhóis nesta plataforma através de bate-papo, e eles estão satisfeitos com o meu trabalho. Você pode conferir meu histórico de trabalho no meu perfil. Na verdade, o processo de nossa comunicação pode ser um bom exemplo disso. Podemos nos comunicar aqui por chat, captura de tela e vídeo e, se a reunião for urgentemente necessária, podemos realizá-la com a ajuda do meu amigo brasileiro.

**Cliente:** Sem problemas, podemos conversar pelo chat mesmo.

### Coleta de dados vs. análise — decisão de faseamento

**Cliente:** Uma última solicitação, você já trabalhou com perfil de clientes? Como eu disse anteriormente, meu objetivo principal é criar perfil de comportamento para estimular ações comerciais.

**Eu:** Trabalhei, sim. No SaaS de agendamento isso era parte central, porque o valor todo daquele produto estava no cliente que volta.

**Cliente:** Acha que podemos criar algo nesse sentido para produtos? Para a ferramenta em geral. O sentido seria dar o contexto do padrão de comportamento para ajudar a IA a realizar vendas de acordo com probabilidade. Faz sentido ou será que é pedir demais? kkk Sou encantado com o campo de análise de dados, mas nunca tive tempo para estudar. Não sei qual é o nível de complexidade disso.

**Eu:** É perfeitamente possível, mas requer mais tempo e implica um orçamento maior para este projeto.

**Cliente:** O que você sugere?

**Eu:** O que você quer dizer com isso?

**Cliente:** Digo, vale a pena implementar o fluxo de coleta de dados durante o desenvolvimento dessa etapa ou deixamos isso para uma segunda fase?

**Eu:** **Coleta agora. Análise depois.**

Coletar é só gravar o evento: essa conversa aconteceu, o agente recomendou tal produto nesse contexto, e o resultado foi esse. É uma tabela e um registro a cada ação. Uns poucos dias de trabalho dentro da fase 1, mal aparece no orçamento.

Analisar é que é caro. Tela, gráfico, correlação, recomendação por taxa. Isso pode esperar, e deve esperar, porque sem dado não tem o que analisar mesmo.

O motivo de não dar pra deixar a coleta pra depois é simples: **conversa que aconteceu e não foi gravada, acabou.** Não tem como recuperar. Se a gente ligar a coleta só na fase 2, tudo que rodar até lá vira zero. Você vai começar a análise do zero, seis meses depois, com a mesma base vazia que teria hoje.

### Credenciais

**Cliente:** Existe alguma chave de API específica que eu forneço para desenvolvimento? Perguntei para o Claude e ele me disse para criar uma chave separada no console da Anthropic. Encontrei: `[CHAVE DA API ANTHROPIC — REDIGIDA]`. Falta o domínio e a conta autenticada pela Meta, certo?

**Eu:** Preciso deles, mas posso começar o desenvolvimento com a API e o VPS agora mesmo.

> ⚠️ A chave foi compartilhada em texto puro no chat e **deve ser revogada e reemitida** no console da Anthropic antes do início do desenvolvimento. Guardar em gerenciador de segredos / variável de ambiente, nunca no repositório.

### Custos do WhatsApp e estratégia de canais

**Cliente:** Ontem quando estava olhando sobre a API do WPP, vi que eles estão adotando uma abordagem diferente. Basicamente os custos em produção vão aumentar, pois a previsão é que eles cobrem por cada mensagem enviada. Pelo que eu entendi o objetivo é dominar a plataforma para ser o provedor de IA mais rentável, aumentando o custo da concorrência.

**Eu:** Sim, é a opção padrão e é muito barata.

**Cliente:** Você considera os custos da API do WhatsApp baratos? Pois estou com essa dúvida, tenho receio da Meta minar e avançar para dominar a plataforma. E uma vertente que estou considerando é focar na integração de outros canais de atendimento, principalmente **Marketplaces**, pois eles não cobram pelo envio de mensagens. E é onde os lojistas de produtos estão majoritariamente. Até mesmo o Mercado Livre fornece uma base muito rica dos produtos.
>
> Referência visual: https://loopia.com.br/ — é um player brasileiro, mas acho que dá pra pegar a essência visualmente no site.

**Eu:** Sobre o custo: pro nosso caso ele é baixo, porque a Meta não cobra a resposta que você manda dentro de 24h depois que o cliente te chama. Como o agente é reativo, quase toda conversa cai nessa janela grátis. Você só paga quando é você que inicia, tipo disparo de marketing. Na prática, atendimento e dúvida pré-compra sai de graça do lado da Meta. O que você paga sempre é a IA, não o WhatsApp.

**Cliente:** Então, esse é o ponto. A nova abordagem deles vai cobrar por todas as respostas.
>
> *"A Meta vai cobrar por respostas enviadas por empresas na API oficial do WhatsApp Business a partir de 1º de outubro de 2026. A tarifa será de US$ 0,0068 (cerca de R$ 0,035) por interação. O aplicativo comum não será afetado, apenas quem utiliza sistemas integrados."*

**Eu:** Seu receio da Meta é legítimo, ela já mudou preço duas vezes e vai mudar de novo. Mas repara que isso é justamente por que a gente desenhou com aquele ponto de contato único.

Sobre marketplace: você tá certo, é onde os lojistas de produto estão e o Mercado Livre tem uma base ótima. Só que trocar WhatsApp por marketplace não tira a dependência, só troca de dono — o ML também muda regra quando quer.

**Cliente:** Você acha que devemos seguir com o WhatsApp normalmente? A ideia não é descartar ele, mas talvez mudar o foco.

**Eu:** E tem um detalhe pra checar: marketplace costuma ser mais fechado que o WhatsApp pra bot de terceiro responder automático. A proteção real não é escolher o canal, é **não depender de nenhum**, e a arquitetura já te dá isso.

Minha sugestão: **MVP no WhatsApp e widget**, que valida rápido e custa pouco. Em paralelo eu levanto se a API do Mercado Livre deixa a gente fazer o que precisa, e se deixar, entra como próximo canal. Aí você tem os dois e não fica refém de nenhum.

**Cliente:** Perfeito, vamos seguir dessa forma.

---

## 4. Decisões fechadas

| Tema | Decisão |
|---|---|
| Arquitetura | Multi-tenant, aplicação de assinatura (SaaS) |
| Canais do MVP | WhatsApp Cloud API + widget próprio; Mercado Livre a avaliar como próximo canal |
| Catálogo | Ferramenta, não memória — busca híbrida (filtro estruturado + semântica na descrição) |
| Preço/estoque | Consulta ao vivo na API; nunca embutidos no índice |
| Ingestão | Feed (CSV/XML/JSON) por URL no onboarding; planilha importada como plano B |
| Integrações | Camada de adaptadores atrás de um ponto de contato único (catálogo, pedido, CRM, KB) |
| Enriquecimento | Plataforma varre feed/página/foto/avaliações; lojista revisa por categoria; conhecimento tácito extraído por conversa |
| Editor de fluxo | Descartado — nós e setas é a maior objeção do lojista |
| Perfil de cliente | **Coleta na fase 1**, análise em fase posterior |
| Prazo | 6 a 8 semanas |
| Comunicação | Chat, screenshot e vídeo; reunião urgente com apoio de intérprete |
| Em aberto | Data de início, orçamento, domínio, conta Meta autenticada |

## 5. Faseamento

1. **Fase 1** — Atendimento automatizado (WhatsApp + widget), onboarding básico, catálogo via feed + API ao vivo, adaptadores, **coleta de eventos** ligada desde o dia um. Piloto com cliente real.
2. **Fase 2** — Atendimento humano: transferência com contexto completo, encerramento com resumo/motivo/oportunidades.
3. **Fase 3** — Loop de melhoria contínua e análise de comportamento/perfil (depende de dados reais acumulados na fase 1).
