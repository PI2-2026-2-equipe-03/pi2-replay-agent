# Changelog

Mudanças relevantes do agente de replay, da mais recente para a mais antiga. O formato segue o [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e as versões seguem o [SemVer](https://semver.org/lang/pt-BR/). Cada versão publicada recebe uma tag `vX.Y.Z`.

## [Não lançado]

### Adicionado
- Janela de configuração no instalador, que monta o `config.json`, com teste da conexão com a API, busca do DVR na rede e teste de um canal (#28). A instalação mostra uma barra de progresso. Com `-Modo` informado ou PowerShell restrito, vale o `config.json` preenchido à mão.

### Corrigido
- O instalador usa o `listen_port` do `config.json` no firewall, na verificação e na atualização automática, em vez de sempre 8080.
- Uma senha do DVR com `@` aparecia em parte no log.

## [0.8.0] - 2026-12-21

### Alterado
- Painel local refeito com a identidade visual do frontend (logo, cores, fontes, tema claro/escuro) e pensado para o operador da arena. Continua um arquivo único, `public/index.html`.
- Aviso no topo da página para cada situação do agente (iniciando, API indisponível, erro ao iniciar, offline), com texto simples e o erro técnico recolhido em "Detalhes técnicos".
- Cartão da arena com os selos de situação do agente e de conexão com o servidor, e a hora da última atualização na cor do estado. Dados velhos ou sem contato com o agente aparecem esmaecidos e avisados, em vez de parecerem atuais.
- Cartões das quadras com os estados gravando, parada, inicializando, sem sinal, reconectando e erro. Buffer, reinícios e o erro técnico completo ficam só nos detalhes (com o significado de códigos comuns do ffmpeg). Quando a gravação reinicia sozinha, o cartão diz isso em uma frase.
- Botão "Gerar replay" com carregamento, sem clique duplo e desabilitado, com explicação, quando não há como gerar (agente não pronto, sem gravação suficiente, sem contato). Respostas do agente viram mensagens amigáveis.
- Histórico de replays em tabela no desktop e em cartões no mobile, com filtros por quadra, situação e período, botão "Atualizar" e "Mostrar mais". Erros e falhas de envio têm uma frase amigável; o motivo técnico fica nos detalhes.
- A lista de replays não exibe mais o player, já que os vídeos ficam em um bucket privado.

### Adicionado
- Modo demonstração do painel com dados simulados: `/?demo=operacao` (ou `problemas`, `iniciando`, `api`, `erro`, `offline`). Nada ali é real. `?intervalo=5` muda o intervalo de atualização, em segundos.
- `npm run mock` (`tools/mock-panel.js`): sobe o servidor do painel com um agente de mentira em três cenários (`operacao`, `problemas`, `instavel`), para testar o painel sem câmera nem API.

### Corrigido
- O relógio da fonte de teste (`test`) travava o ffmpeg no Windows (código 3221225477), porque o `drawtext` sem arquivo de fonte cai no fontconfig, que não tem configuração padrão lá. Agora o filtro usa um arquivo de fonte do sistema e, sem nenhuma fonte conhecida, o relógio fica desligado. Câmeras reais (RTSP ou arquivo) não eram afetadas.

## [0.7.0] - 2026-12-17

### Adicionado
- Composição do replay por câmera, configurada pelo administrador: proporção, região do recorte (centro e zoom), posição do vídeo e arte de fundo (`padrao`, `ondas`, `quadra` ou `liso`). Mudanças valem sem reiniciar o agente (#18).

### Alterado
- **O padrão do replay passa de 9:16 em tela cheia para 16:9 sobre a arte de fundo `padrao`**, em toda câmera sem composição configurada. Para manter o formato anterior, configure `9:16` na câmera (#18).

## [0.6.0] - 2026-12-15

### Alterado
- As logos dos patrocinadores saem em uma linha única logo acima dos controles do player, no lugar da grade de até 2x2 entre 68% e 82% da altura.

## [0.5.1] - 2026-12-14

### Corrigido
- O instalador instala o ffmpeg para toda a máquina (`--scope machine`). Com o winget 1.30, a instalação falhava em PCs sem ffmpeg, porque pacotes portáteis no escopo do usuário são recusados com permissão de administrador.
- Quando a instalação do ffmpeg falha, a mensagem mostra o código de saída do winget.

## [0.5.0] - 2026-12-13

### Adicionado
- Replay vertical 9:16 (720x1280) com as logos dos patrocinadores em grade e a marca da aplicação (#11).
- Logos dos patrocinadores da quadra no replay, com cache local e prévia visual (#9).
- Suíte de testes automatizados com `node:test` (#6).
- Limite de 2 recortes simultâneos, para não saturar a CPU que grava o buffer.
- Limpeza dos clipes que não serão mais enviados e aviso de pouco espaço em disco (`disco_livre_mb` no `/api/status`).
- CI no GitHub Actions (testes no Windows e no Linux, e lint) e ESLint (`npm run lint`).
- Atualização automática: a tarefa `ReplayAgentUpdate` busca a tag `vX.Y.Z` mais nova a cada 15 minutos e reinicia o agente quando ele está ocioso, com volta automática se a versão nova não responder.
- `/api/status` informa `versao`, `recortes_em_andamento` e `segundos_desde_ultimo_clique`.

### Alterado
- O `agent.log` é rotacionado por tamanho durante a execução, e não só ao iniciar.
- Erro não tratado encerra o agente para a tarefa agendada reiniciá-lo; a vigia da tarefa passou de 5 para 1 minuto.
- Campos numéricos inválidos no `config.json` impedem o início, com o nome do campo no log.
- Simulador do botão e prévia visual movidos para `tools/`; o painel passou a se chamar "Painel do agente".
- Instalador e remoção compartilham `windows/common.ps1`.

### Removido
- Campo `modo` do `/api/status`, aviso de migração do `id_arena`, opção `test_overlay` e a regra de firewall antiga "Replay Agent".

### Segurança
- A pasta de instalação fica restrita a Administradores e SYSTEM. Antes, qualquer usuário do PC podia alterar o código, que roda como SYSTEM, e ler o token.
- O servidor local não envia mais cabeçalhos CORS. Pela rede local, só o endpoint do botão responde.

## [0.4.1] - 2026-11-28

### Corrigido
- Impede agentes duplicados na mesma pasta `data` e encerra `ffmpeg` órfãos de um agente encerrado à força (#5).

## [0.4.0] - 2026-11-28

### Alterado
- A arena é identificada pelo `codigo_arena` (`ARENA-XXXX`) no `config.json`, no lugar do `id_arena` (#2).

## [0.3.0] - 2026-11-27

### Adicionado
- Versão inicial: buffer por câmera, recorte dos últimos 30 s, fila persistente, envio pela API Repeteco e instalação como tarefa agendada.
