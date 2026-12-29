# Repeteco · Agente de Replay

O Repeteco grava continuamente as câmeras das quadras de uma arena. Quando o jogador aperta o botão da quadra, ele recebe **os últimos 30 segundos de jogo** em vídeo, disponível por link em poucos segundos.

Este agente roda no PC da recepção da arena. Ele mantém um buffer de vídeo de cada câmera, recorta o trecho quando o botão é apertado e envia o replay para a API do Repeteco, que registra no banco e guarda o arquivo no armazenamento (Cloudflare R2).

## Como funciona

```
                     PC da arena (Windows)                                 Nuvem
              ┌─────────────────────────────────────────┐        ┌──────────────────────────┐
DVR (RTSP) ──►│ ffmpeg grava pedaços de 2 s (buffer 2 min)│        │ API Repeteco             │──► Postgres
              │                                           │  HTTPS │  configuração da arena   │
Botão ───────►│ clique → recorta 30 s → fila → envio      │───────►│  registro do replay      │
(ESP32, HTTP) └─────────────────────┬─────────────────────┘        │  URLs pré-assinadas      │
                                    │ upload direto do vídeo       └──────────────────────────┘
                                    ▼
                         Armazenamento (R2)
```

1. **Configuração:** ao iniciar, o agente busca na API as quadras, as câmeras e os patrocinadores da arena (`codigo_arena`). Ele guarda uma cópia local para continuar funcionando se a API estiver fora do ar. A cópia só é usada se for da mesma arena do `config.json`.
2. **Buffer:** para cada câmera, um processo `ffmpeg` grava pedaços `.ts` de 2 s numa pasta própria e mantém só os últimos 2 minutos. Um vigia reinicia o `ffmpeg` se ele cair ou parar de produzir pedaços.
3. **Clique:** o botão da quadra (ou o simulador) chama `POST /api/replay?quadra=1`. O agente registra a hora exata do clique e junta os pedaços que cobrem os 30 s anteriores. No máximo 2 replays são recortados ao mesmo tempo (os demais esperam a vez), para não saturar a CPU que grava o buffer. O replay sai **vertical (720x1280)**, com a imagem da câmera na composição configurada (por padrão, 16:9 sobre uma arte de fundo), as logos dos patrocinadores e a marca da aplicação (ver [Replay vertical e marca d'água](#replay-vertical-e-marca-dágua)).
4. **Fila:** o replay entra numa fila persistente (`data/db/replays.json`). Ela sobrevive a reinícios do PC e a quedas de internet.
5. **Envio:** o agente cria o replay na API (status `pendente`), recebe URLs pré-assinadas, envia o vídeo e a miniatura direto para o armazenamento e confirma o envio. A partir daí o replay fica `disponivel`.

> Para rodar, o agente usa só a biblioteca padrão do Node.js (sem `npm install`) e o `ffmpeg`. As dependências do `package.json` são só de desenvolvimento (lint). Como não há nenhum executável próprio, ele roda mesmo com o Controle Inteligente de Aplicativos do Windows 11 ativado.

## Estrutura

| Caminho | Conteúdo |
|---|---|
| `src/index.js` | Ponto de entrada: carrega a configuração, sobe o painel e inicia o agente |
| `src/agent.js` | Núcleo: quadras, buffers, clique → recorte → fila → envio |
| `src/recorder.js` | Buffer circular por câmera (um `ffmpeg` por câmera, com vigia) |
| `src/clipper.js` | Recorte dos últimos N segundos a partir dos pedaços do buffer |
| `src/watermark.js` | Replay vertical e marca d'água: cache das logos, linha dos patrocinadores, marca da aplicação e filtro do `ffmpeg` |
| `src/composition.js` | Composição por câmera: padrões, validação e geometria do recorte |
| `assets/fundos/` | Artes de fundo do replay |
| `assets/marca-dagua/` | Arte da marca da aplicação (animação de entrada e PNG final) |
| `src/queue.js` | Fila local persistente dos replays |
| `src/api.js` | Cliente da API Repeteco |
| `src/server.js` | Servidor HTTP local: endpoint do botão, status e painel |
| `src/ffmpeg.js` | Execução do `ffmpeg` para tarefas curtas (recorte, miniatura, validação de imagens) |
| `src/setup.js` | Apoio à janela de configuração: validação, teste da API, busca e teste do DVR |
| `src/config.js` · `src/log.js` · `src/util.js` | Configuração (e versão, lida do `package.json`), log e utilitários |
| `public/index.html` | Painel local (http://localhost:8080), arquivo único; `?demo=` abre com dados simulados |
| `tools/` | Ferramentas de desenvolvimento, que não vão para o PC da arena: simulador do botão (`npm run button`), prévia visual do replay (`npm run preview:watermark`), prévia da janela de configuração (`configure-preview.ps1`) e mock do painel (`npm run mock`) |
| `windows/` | Instalação como tarefa agendada do Windows, atualização automática (`update.ps1`) e `common.ps1`, com o que esses scripts compartilham |
| `install.cmd` · `uninstall.cmd` | Atalhos de instalação e remoção (duplo clique) |
| `data/` | Gerado em execução: buffer, clipes, fila, logos e logs |

## Requisitos

- **Node.js 20+** e **ffmpeg**. No Windows, o instalador baixa os dois via `winget` se faltarem.
- **API Repeteco** acessível, com a arena cadastrada e as quadras com câmeras ativas.

## Configuração (`config.json`)

No PC da arena, o instalador abre a [janela de configuração](#janela-de-configuração), que monta o arquivo. Para preencher à mão, copie `config.example.json` para `config.json`:

| Campo | Padrão | Descrição |
|---|---|---|
| `api_url` | — | Endereço do pi2-backend (ex.: `https://<URL do pi2-backend>` ou `http://localhost:3000` em teste) |
| `agent_token` | — | Token da arena, exibido uma única vez ao ser gerado no backend (veja [Token do agente](#token-do-agente)) |
| `codigo_arena` | — | Código da arena que este PC atende, no formato `ARENA-XXXX` (letras e números, sem `0`, `O`, `1` e `I`). Ele só identifica a arena: quem autentica é o `agent_token`. |
| `dvr_rtsp_template` | — | Endereço RTSP do DVR, com `{canal}` no lugar do número do canal. Ex.: `rtsp://u:s@192.168.1.20:554/cam/realmonitor?channel={canal}&subtype=0` |
| `listen_port` | 8080 | Porta do painel e do endpoint do botão |
| `clip_seconds` | 30 | Duração do replay (antes do clique) |
| `segment_seconds` / `buffer_seconds` | 2 / 120 | Tamanho de cada pedaço / quanto vídeo manter no buffer |
| `latency_compensation_seconds` | 0 | Compensa o atraso do RTSP (≈1–2 s com DVR real) |
| `debounce_seconds` | 10 | Ignora cliques repetidos na mesma quadra por esse tempo. Mantenha igual ao intervalo mínimo entre replays da quadra no backend (10 s): com um valor menor, o botão recebe `202` para um clique que o backend vai recusar |
| `stall_seconds` | 10 | Reinicia o `ffmpeg` se não surgir pedaço novo nesse tempo |
| `keep_local_clips` | false | Mantém uma cópia local dos clipes depois do envio |

**Origem do vídeo de cada câmera** (campo `identificador` da câmera, cadastrado na API):

| Valor | Origem |
|---|---|
| `test` | Vídeo de teste gerado pelo ffmpeg, com relógio na imagem (sem o relógio se o `drawtext` não estiver disponível) |
| `1`, `2`, … | Canal do DVR, usando o `dvr_rtsp_template` |
| `file:C:/videos/jogo.mp4` | Arquivo em loop |
| `rtsp://…` | Endereço RTSP explícito |

### Token do agente

Cada arena tem o próprio token. O backend guarda só o hash dele, por isso o token aparece **uma única vez**, no momento em que é gerado. Gere de uma destas formas:

- pelo administrador, em `POST /api/arenas/<id_arena>/agent-token`;
- no terminal do pi2-backend: `npm run agent:token -- <id_arena>`.

As duas formas recebem o UUID da arena e mostram também o código dela (`arenaCode` na resposta da rota). Copie o token para `agent_token` e o código para `codigo_arena` no `config.json`.

Gerar um token novo desativa os anteriores da arena. Depois disso, atualize o `agent_token` no `config.json` e reinicie o agente.

### Janela de configuração

Aberta pelo `install.cmd` e seguida de uma tela com o progresso da instalação, é um assistente em etapas: **Antes de começar** (o que ter em mãos), **Conta da arena**, **Câmeras (DVR)** e **Revisar e instalar**. Vem preenchida com a configuração instalada (ou com o `config.json` da pasta de origem) e, nesse caso, começa direto na conta. Campos que ela não mostra são mantidos.

- **Testar conexão:** valida o endereço da API, o token e o código da arena (só leitura) e lista as quadras e os canais.
- **Buscar DVR:** procura na rede local (faixa `/24`) aparelhos que respondem ao ONVIF ou têm a porta RTSP aberta. Não descobre usuário nem senha, e não alcança um DVR em outra sub-rede.
- **Testar DVR:** lê um quadro do canal informado.
- **Modelo:** monta o endereço RTSP de DVRs Intelbras/Dahua ou Hikvision; em **Outro**, informe o endereço completo, com `{canal}`.

Para **reconfigurar**, rode o `install.cmd` de novo e escolha **[A]tualizar**. Com `-Modo` informado, a janela não abre. Se o PowerShell estiver em modo restrito (Constrained Language Mode), ela também não abre, e vale o `config.json` preenchido à mão.

Para ver a janela sem instalar nada: `powershell -ExecutionPolicy Bypass -File .\tools\configure-preview.ps1` (o progresso é simulado).

## Executar localmente (teste)

```powershell
cd pi2-replay-agent
copy config.example.json config.json
notepad config.json
node src\index.js
```
Se o agente já estiver instalado neste PC, a tarefa **ReplayAgent** ocupa a porta 8080 e o agente do terminal encerra com "porta 8080 em uso". Para testar mesmo assim, pare a tarefa antes (`schtasks /End /TN ReplayAgent`, como administrador) ou use outro `listen_port` no `config.json` do repositório. Lembre que, com as duas instâncias rodando, cada câmera recebe duas conexões RTSP. Não rode o `index.js` de dentro de `C:\ReplayAgent` com a tarefa ativa: o agente recusa a segunda instância na mesma pasta `data`.

Abra o painel em **http://localhost:8080** e espere cerca de 30 s para o buffer encher. Em outro terminal, simule o botão:
```powershell
npm run button -- 1                      # um clique na quadra 1
npm run button                           # interativo: digite o número da quadra
npm run button -- 2 --every 45 --count 5
Invoke-RestMethod -Method Post "http://localhost:8080/api/replay?quadra=1"   # mesma chamada do ESP32
```
Saída esperada:
```
● 11:01:12 clique na quadra 1 -> replay 20261115-110112-62e6e5
✔ pronto em 3.7s · 30.0s de vídeo
  id_replay: 59ab7c68-…
  replays/<id_arena>/<id_quadra>/2026/11/15/<id_replay>.mp4
```
A última linha é a chave do vídeo no R2. O armazenamento é privado: o app obtém o link temporário pelo backend (`GET /api/replays/:id`).
Para testar sem DVR, cadastre na API câmeras com `identificador = 'test'`.

### Testar só o painel (sem câmera, API ou tag)

O painel é um arquivo único (`public/index.html`), então dá para testar uma branch sem instalar nem publicar tag: faça o checkout da branch e rode `node src\index.js` como acima (a instalação em `C:\ReplayAgent` só muda quando uma tag nova é publicada).

Para ver todos os estados sem agente real, use `npm run mock` (cenário `operacao`) ou escolha o cenário com `npm run mock -- --cenario problemas`:
```powershell
npm run mock                              # atalho para o cenário operacao
node tools\mock-panel.js --cenario operacao     # http://localhost:8091: 3 quadras gravando, clique gera replay
node tools\mock-panel.js --cenario problemas    # http://localhost:8092: quadras com defeito e replays com erro
node tools\mock-panel.js --cenario instavel     # http://localhost:8093: o agente alterna entre iniciando, API fora, erro e offline
```
Cada cenário usa o servidor real do agente com um agente de mentira (`--port` muda a porta). Também há dados simulados dentro do próprio painel: abra `/?demo=operacao` (ou `problemas`, `iniciando`, `api`, `erro`, `offline`); uma barra amarela avisa que nada ali é real. `?intervalo=5` muda o intervalo de atualização, em segundos.

## Testes e lint

```powershell
npm test          # testes
npm install       # uma vez, para o lint
npm run lint      # ESLint com as regras recomendadas
```

O CI (`.github/workflows/ci.yml`) roda os testes no Windows e no Linux, com o `ffmpeg`, e o lint a cada push na `main` e em cada pull request. As mudanças de cada versão ficam no [CHANGELOG](CHANGELOG.md).

Usa o executor de testes nativo do Node (`node:test`), sem dependências, e exige Node 20 ou superior. Os testes ficam em `tests/` e não precisam de API, DVR nem câmeras: `fetch`, `Api` e `Recorder` são substituídos por dublês, e cada teste usa uma pasta temporária própria. Eles cobrem:

- leitura do `config.json` (`codigo_arena`, limites de tempo, campos numéricos, BOM);
- janela de configuração: gravação do JSON, endereço do DVR (só no Windows), teste da API, busca e teste do DVR;
- log: rotação por tamanho durante a execução;
- limite de recortes simultâneos e espaço em disco;
- cliente da API: formato de erro, token e quais erros são definitivos;
- buffer: nome dos pedaços, início preciso, limpeza e pedaços em uso;
- seleção dos pedaços que formam os 30 s do replay;
- fila local: persistência, ordenação e descarte dos antigos;
- clique (debounce, quadra desconhecida), configuração com a API fora do ar e cache por arena;
- envio: sucesso, erro definitivo com descarte no backend e remoção dos arquivos locais, limpeza dos clipes que não serão enviados, novas tentativas com espera crescente, `409` em `upload-urls` e falha só na miniatura;
- trava de instância única, `ffmpeg` órfão e PID reaproveitado;
- servidor HTTP local, porta ocupada, ausência de CORS e acesso pela rede local;
- replay vertical e marca d'água: linha das logos, escala, filtro do `ffmpeg`, tentativas sem a marca, cache das logos (download, URL alterada, patrocinador removido, logos inválidas), limite de 4 logos e atualização periódica dos patrocinadores;
- composição por câmera: padrões, campos inválidos, região do recorte, posição do vídeo, arte de fundo, fps preservado e troca sem reiniciar;
- verificação visual: o teste gera vídeos 720x1280 e confere os pixels onde cada logo e a marca da aplicação devem (ou não) aparecer, incluindo a transparência, o fim da duração e a troca da animação pelo PNG.

Os testes que usam o `ffmpeg` (processo órfão e marca d'água) são pulados se ele não estiver no `PATH`.

## Replay vertical e marca d'água

Todo replay é recodificado (`libx264`, preset `veryfast`) em **720x1280**, em poucos segundos para 30 s de vídeo.

### Composição por câmera

Vem da API em `quadras[].camera.composicao` (tabela `camera_composicao` do backend) e fica guardada em `data/remote-config.json`. O agente a lê de novo a cada 10 minutos, sem reiniciar. O `config.json` não define nada dela.

| Campo | Valores | Padrão |
|---|---|---|
| `proporcao` | `L:A` (o backend oferece `9:16`, `4:5`, `1:1`, `4:3` e `16:9`) | `16:9` |
| `recorte.x`, `recorte.y` | centro do recorte, de 0 a 1 | `0.5` |
| `recorte.zoom` | de 1 a 3 | `1` |
| `posicao_video` | `centro` ou `alto` | `centro` |
| `arte_fundo` | `padrao`, `ondas`, `quadra` ou `liso` (arquivo `assets/fundos/<id>.png`) | `padrao` |

Câmera sem composição (`null`) usa todos os padrões. Campo inválido usa o padrão daquele campo e vai para o log. As artes vêm do gerador do **pi2-frontend** e são as mesmas de `public/fundos/`, exibidas na prévia do administrador.

#### Geometria

Para um frame `iw × ih` e proporção `r = L/A`. O editor do administrador reproduz estas regras; mudança aqui exige mudança no front.

1. **Tamanho do recorte:** o maior retângulo de proporção `r` que cabe no frame, dividido por `zoom`, em valores pares.
2. **Posição do recorte:** centrado em `(x·iw, y·ih)` e limitado às bordas do frame.
3. **Tamanho na saída:** `w = 720` e `h = 720/r` (par). Se `h > 1280`, então `h = 1280` e `w = 1280·r`.
4. **Posição na saída:** centralizado na horizontal. Na vertical, `(1280 − h) · 0,5` em `centro` e `(1280 − h) · 0,3` em `alto`, arredondado para o par abaixo. Em 16:9 e `centro`, o vídeo fica em 720x406 a partir de `y = 436`.

### Logos dos patrocinadores

Os patrocinadores vêm da API em cada quadra (`patrocinadores[{ id_patrocinador, nome, foto_url, duracao, escala }]`). O agente:

- baixa as logos para `data/logos/` (PNG, JPEG ou WebP, até 5 MB) e só baixa de novo quando a `foto_url` muda. Logo sem URL, com erro no download ou em formato que o `ffmpeg` não lê é ignorada e registrada no log;
- busca os patrocinadores de novo a cada 10 minutos, sem reiniciar. Com a API fora do ar, mantém as logos atuais;
- aplica até 4 logos por replay, na ordem da API, em uma linha única logo acima dos controles do player (de 80% a 87,5% da altura), lado a lado e com o conjunto centralizado. Cada logo cabe numa caixa de 80% da sua célula, mantendo a proporção, com 85% de opacidade;
- reduz a caixa pela `escala` do patrocinador (0 a 1; ausente ou inválida vale 1);
- mostra cada logo do início do replay até a sua `duracao` (em segundos).

### Marca da aplicação

A marca repeteco fica no canto superior direito: uma animação de entrada de 4,6 s (o "e" gira e a palavra sai dele, em cor) e depois o estado final em cinza claro. A arte está em `assets/marca-dagua/`, copiada de `public/marca-dagua/` do **pi2-frontend**, onde é gerada a partir do estudo (`docs/design/briefings/marca-dagua-replay.md`). Para atualizar, gere de novo no front e copie os dois arquivos.

O clipe de entrada é WebM VP9 com transparência e precisa de um `ffmpeg` com `libvpx-vp9` (as builds completas para Windows já trazem).

### Falhas

Se o recorte falhar, o agente tenta de novo, nesta ordem: sem a animação da marca (só o PNG final), sem logos e marca e, por último, com o recorte central sem zoom sobre fundo liso. Uma arte de fundo ilegível vira fundo liso antes do recorte, sem afetar logos e marca. Cada falha vai para o log.

### Prévia visual

```powershell
npm run preview:watermark                       # logos de exemplo
npm run preview:watermark -- logo1.png logo2.jpg   # até 4 logos reais
```

Gera em `data/preview/`, separado por pasta:

| Pasta | Conteúdo |
|---|---|
| `composicao/<proporção>/<posição>/<arte>.png` | As 40 combinações de proporção, posição e arte de fundo |
| `recorte/<proporção>/zoom-<z>/<ponto>.png` | Zoom 1, 2 e 3 com o centro do recorte em 9 pontos do frame, em cada proporção |
| `camera-4x3/<proporção>.png` | Fonte 4:3 (DVR analógico) em cada proporção |
| `sem-arte/<proporção>.png` | O fundo azul liso usado quando nenhuma arte pode ser lida |
| `logos/` | Um `.mp4` por cenário (0 a 4 logos) e `watermark-preview.png`, uma grade com os frames de 1 s (entrada da marca), 2,5 s (marca em cor) e 6 s (marca em cinza) |

## Instalar no PC da arena

Dê **duplo clique em `install.cmd`**, confirme o aviso do Windows (UAC) e preencha a [janela de configuração](#janela-de-configuração). A permissão de administrador é necessária para iniciar o agente no boot, sem login, e ajustar firewall e energia. Também é possível rodar manualmente, no PowerShell como Administrador dentro de `pi2-replay-agent`:
```powershell
powershell -ExecutionPolicy Bypass -File .\windows\install.ps1
```

O instalador:
1. Verifica se já existe uma instalação (pasta, tarefa, firewall e processos). Se houver, pergunta se deve **[A]tualizar** (mantém `config.json` e `data\`), **[R]einstalar** do zero ou **[C]ancelar**. Para rodar sem perguntas, use `-Modo Atualizar` ou `-Modo Reinstalar`.
2. Instala o Node.js LTS e o ffmpeg via `winget`, se faltarem.
3. Copia o agente para `C:\ReplayAgent` (o `ffmpeg.exe` vai para `C:\ReplayAgent\bin`) e restringe o acesso à pasta a Administradores e SYSTEM: o código roda como SYSTEM e o `config.json` guarda o token e a senha do DVR.
4. Prepara a [atualização automática](#atualização-automática): instala o Git via `winget`, se faltar, e transforma a pasta num repositório Git na tag da versão instalada.
5. Desativa a suspensão e a hibernação na tomada.
6. Libera no firewall (rede privada) a porta configurada em `listen_port` (8080 por padrão), para os botões. Depois de mudar a porta, rode o instalador de novo.
7. Cria a tarefa agendada **ReplayAgent**. Ela roda como SYSTEM ao ligar o PC, sem precisar de login. Uma vigia tenta iniciá-la a cada minuto, o que a relança se o agente cair. Cria também a tarefa **ReplayAgentUpdate**, da atualização automática.
8. Inicia o agente e mostra o estado das câmeras.

Na BIOS do PC, ative **Restore on AC Power Loss = Power On**, para que ele volte sozinho depois de uma queda de energia.

**Atualizar:** é automático (veja abaixo). Para forçar uma versão, ou quando o instalador mudar, rode o `install.cmd` de novo a partir da pasta com a versão nova e escolha **[A]tualizar**.

**Remover:** dê duplo clique em `uninstall.cmd` (ou rode `windows\uninstall.ps1`; use `-Forcar` para pular a confirmação). Ele encerra o agente, remove as duas tarefas e a regra de firewall e apaga a pasta `C:\ReplayAgent`, incluindo os replays ainda não enviados.

Comandos úteis (no PowerShell como Administrador, porque a pasta é restrita):
```powershell
schtasks /Query /TN ReplayAgent /V /FO LIST                      # estado da tarefa
schtasks /End /TN ReplayAgent; schtasks /Run /TN ReplayAgent     # reiniciar o agente
Get-Content C:\ReplayAgent\data\logs\agent.log -Tail 30 -Wait -Encoding UTF8   # log ao vivo
schtasks /Run /TN ReplayAgentUpdate                              # procurar atualização agora
Get-Content C:\ProgramData\Repeteco\logs\update.log -Tail 20 -Encoding UTF8  # log da atualização
```

### Atualização automática

A tarefa **ReplayAgentUpdate** roda `windows\update.ps1` como SYSTEM a cada 15 minutos. O PC não precisa estar exposto na rede: é ele quem busca a versão nova no GitHub (repositório público, sem credencial).

1. Busca as tags e escolhe a versão publicada mais nova (`vX.Y.Z`). Só avança: nunca volta para uma versão mais antiga.
2. Só continua com o agente ocioso: nenhum recorte em andamento e nenhum clique nos últimos 10 minutos (`/api/status`). Se não, tenta de novo na próxima execução.
3. Desativa a tarefa do agente, encerra o agente, troca o código (`git checkout` da tag) e inicia o agente de novo. `config.json`, `data\` e `bin\` ficam fora do Git e não são tocados.
4. Confere se o agente responde com a versão nova em até 90 s. Se não responder, volta para a versão anterior e não tenta mais aquela versão (`data\update-falhou.txt`) até sair uma mais nova.

**Publicar uma versão:** atualize a versão no `package.json` e no [CHANGELOG](CHANGELOG.md), faça o merge na `main` e crie a tag `vX.Y.Z` no commit do merge (`git tag v0.5.0 && git push origin v0.5.0`). As arenas atualizam em até 15 minutos, quando estiverem ociosas.

A atualização fica desligada (o agente funciona normalmente) quando o Git não está disponível, quando o PC não acessa o GitHub, ou quando a versão instalada não tem tag publicada (versão de desenvolvimento). Ela também é suspensa se algum arquivo do agente for alterado à mão em `C:\ReplayAgent`. Mudanças no instalador (tarefas, firewall, energia) continuam exigindo rodar o `install.cmd`.

## Logs

| Arquivo | Conteúdo |
|---|---|
| `data\logs\agent.log` | Funcionamento do agente: cliques, recortes, envios e erros. Ao passar de 10 MB (verificado a cada linha), o atual vira `agent.log.1` |
| `data\logs\ffmpeg-<id_camera>.log` | Saída do `ffmpeg` de cada câmera |
| `C:\ProgramData\Repeteco\logs\install-*.log` | Cada execução do instalador, com a saída dos comandos |
| `C:\ProgramData\Repeteco\logs\uninstall-*.log` | Cada execução da remoção |
| `C:\ProgramData\Repeteco\logs\update.log` | Atualização automática: versões encontradas, adiamentos, trocas e voltas. Acima de 1 MB, o anterior vira `update.log.1` |

Os logs de instalação e remoção ficam fora de `C:\ReplayAgent`, para continuarem disponíveis depois de uma remoção.

## Comportamento em falhas

| Situação | O que acontece |
|---|---|
| API fora do ar ao iniciar | O painel sobe e mostra "aguardando a API"; o agente tenta de novo ou usa a última configuração salva |
| API cai depois | Os replays ficam na fila e são enviados quando ela volta, com a hora original do clique |
| `ffmpeg` cai ou trava | É reiniciado em cerca de 1 s |
| PC reinicia | A tarefa sobe no boot e os envios pendentes são retomados |
| Erro não tratado no agente | Vai para o log, os `ffmpeg` são encerrados e o agente sai com erro. A vigia da tarefa o inicia de novo em até 1 minuto |
| Recorte interrompido ou envio recusado de forma definitiva | O vídeo local é apagado. Ao iniciar, o agente também apaga de `data\clips` o que não está pendente de envio |
| Pouco espaço em disco (menos de 2 GB) | Aviso no log (verificado ao iniciar e a cada 10 minutos). O espaço livre aparece em `disco_livre_mb` no `/api/status` |
| Valor inválido no `config.json` | O agente não inicia e o log indica o campo (ex.: `clip_seconds deve ser um número`) |
| Clique repetido | Responde `429` durante o `debounce_seconds` |
| Porta já em uso (ex.: outro agente rodando) | O agente encerra com "porta 8080 em uso; outro agente já está rodando?" e não inicia as câmeras |
| Outro agente usando o mesmo `data_dir` | O agente encerra com "outro agente (PID N) já está rodando nesta pasta". A trava fica em `data\agent.lock` |
| Agente encerrado à força (ex.: `schtasks /End`) | Os `ffmpeg` dele podem continuar vivos. O próximo agente encontra a trava abandonada e encerra esses `ffmpeg` antes de começar |
| Logo de patrocinador indisponível ou inválida | É ignorada (com aviso no log) e o replay sai com as demais logos |
| Falha ao aplicar a marca d'água | O replay é gerado sem a animação da marca e, se ainda falhar, sem imagens, com aviso no log |
| Arte de fundo ausente ou ilegível | O replay usa a arte `padrao` ou, sem ela, fundo azul liso, com aviso no log |
| Arte da marca ausente em `assets/marca-dagua/` | O agente avisa no log ao iniciar e gera os replays sem a marca da aplicação |
| Pedaço do buffer em uso por outro processo | Fica no buffer, com um aviso no log, em vez de impedir a inicialização |

## Endpoints

**Locais** (servidos pelo agente na porta 8080). Pela rede local, só o endpoint do botão responde; as demais rotas respondem `403` fora deste PC. Não há cabeçalhos CORS: um site aberto no navegador não consegue chamar o agente.

| Método | Rota | Uso |
|---|---|---|
| `POST` | `/api/replay?quadra=<número ou id_quadra>` | Clique do botão |
| `GET` | `/api/status` | Estado do agente e das câmeras |
| `GET` | `/api/replays` · `/api/replays/:id` | Replays da fila |
| `GET` | `/` | Painel |

**API Repeteco** usada pelo agente (header `Authorization: Bearer <agent_token>`):

| Método | Rota | Uso |
|---|---|---|
| `GET` | `/api/agent/arenas/:codigo_arena/config` | Quadras, câmeras ativas e patrocinadores |
| `POST` | `/api/agent/replays` | Cria o replay (`pendente`) com a hora do clique |
| `POST` | `/api/agent/replays/:id/upload-urls` | URLs pré-assinadas (vídeo e miniatura) |
| `POST` | `/api/agent/replays/:id/complete` | Confirma o envio → `disponivel` |
| `DELETE` | `/api/agent/replays/:id` | Descarta um replay que não pôde ser gerado |

**Status do replay:** `pendente` (registrado, vídeo sendo enviado) → `disponivel` (vídeo no armazenamento, `arquivo_url` preenchido) → `excluido` (prazo de `expira_em` vencido; arquivos apagados pela limpeza da API).

## Limitações atuais

- Quadras ou câmeras novas só são lidas quando o agente reinicia (os patrocinadores são atualizados a cada 10 minutos).
- O botão usa HTTP na rede local; MQTT está previsto para uma próxima fase.
