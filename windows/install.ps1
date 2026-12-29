# Repeteco · instala o agente de replay no PC da arena.
#
# Uso: duplo clique em install.cmd (pede permissão de administrador sozinho), ou
#   PowerShell como Administrador, dentro da pasta pi2-replay-agent:
#   powershell -ExecutionPolicy Bypass -File .\windows\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\windows\install.ps1 -Modo Atualizar     # sem perguntas
#
# Sem -Modo, abre a janela de configuração (configure.ps1), que monta o config.json. A porta usada no
# firewall e nas tarefas vem do listen_port, a menos que -Porta seja informado.
#
# -Modo (quando já existe uma instalação):
#   Perguntar  (padrão) mostra o que foi encontrado e pergunta o que fazer
#   Atualizar  substitui o programa e mantém data\ (fila de envios, clipes, logs) e o config.json
#   Reinstalar apaga a pasta de destino inteira e instala do zero
#   Cancelar   não mexe em nada
#
# - Nada aqui é executável próprio: usa Node.js (assinado pela OpenJS Foundation), ffmpeg
#   (liberado pela reputação da Microsoft) e ferramentas do próprio Windows. Por isso funciona
#   com o Controle Inteligente de Aplicativos ativado.
# - Escrito para funcionar em "Constrained Language Mode" (só cmdlets e comandos nativos).
# - Log de cada execução: C:\ProgramData\Repeteco\logs\install-AAAAMMDD-HHMMSS.log

param(
  [string]$Destino = "C:\ReplayAgent",
  [int]$Porta = 8080,
  [ValidateSet("Perguntar", "Atualizar", "Reinstalar", "Cancelar")]
  [string]$Modo = "Perguntar"
)

# "Continue": no Windows PowerShell 5.1, "Stop" transforma a saída de erro de comandos nativos
# (ex.: schtasks /End sem tarefa) em erro fatal. As verificações são feitas explicitamente.
$ErrorActionPreference = "Continue"
$Origem = Split-Path -Parent $PSScriptRoot
$Tarefa = "ReplayAgent"
$TarefaUpdate = "ReplayAgentUpdate"
$RepoUrl = "https://github.com/PI2-2026-2-equipe-03/pi2-replay-agent.git"
$RegraFirewall = "Repeteco Replay Agent"
$Inicio = Get-Date

$script:Operacao = "Instalação"
$script:Total = 10
. (Join-Path $PSScriptRoot "common.ps1")
Iniciar-Log "install"

# ───────────────────────────── utilitários ─────────────────────────────
# As tarefas ficam desativadas enquanto os arquivos são trocados: a vigia (a cada minuto) não pode
# iniciar o agente, nem a atualização automática trocar o código, no meio da cópia. Uma falha no
# meio do caminho reativa as tarefas.
$script:TarefasDesativadas = @()
function Desativar-Tarefa([string]$nome) {
  Rodar "schtasks /End /TN $nome" { schtasks /End /TN $nome } | Out-Null
  if ((Rodar "schtasks /Change /DISABLE $nome" { schtasks /Change /TN $nome /DISABLE }) -eq 0) { $script:TarefasDesativadas += $nome }
}
function Reativar-Tarefas {
  foreach ($nome in $script:TarefasDesativadas) {
    Rodar "schtasks /Change /ENABLE $nome" { schtasks /Change /TN $nome /ENABLE } | Out-Null
  }
  $script:TarefasDesativadas = @()
}
# config.json montado pela janela fica num temporário (tem token e senha): apagado ao terminar.
$script:CfgJanela = $null
function Remover-CfgJanela {
  if ($script:CfgJanela) { Remove-Item -Force -LiteralPath $script:CfgJanela -ErrorAction SilentlyContinue }
}
function Ao-Falhar { Reativar-Tarefas; Remover-CfgJanela }

# Registra uma tarefa agendada a partir do XML em windows\, trocando os marcadores __NOME__.
function Registrar-Tarefa([string]$nome, [string]$arquivoXml, [hashtable]$valores) {
  $xml = Get-Content -Raw -Path (Join-Path "$Origem\windows" $arquivoXml)
  foreach ($k in $valores.Keys) { $xml = $xml.Replace("__$($k)__", "$($valores[$k])") }
  $tmp = Join-Path $env:TEMP $arquivoXml
  Set-Content -Path $tmp -Value $xml -Encoding Unicode
  $codigo = Rodar "schtasks /Create $nome" { schtasks /Create /TN $nome /XML $tmp /F }
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  return $codigo
}

# Git no repositório da instalação (safe.directory: a pasta pertence aos Administradores).
function Git-Destino([string]$desc, [string[]]$argumentos) {
  return Rodar "git $desc" { & $git -c safe.directory=* -C $Destino @argumentos }
}

# Transforma a instalação num repositório Git na tag da versão instalada (vX.Y.Z), para a tarefa
# de atualização conseguir trocar de versão. Sem a tag publicada (versão de desenvolvimento), a
# atualização automática fica desligada. Devolve $true se ficou pronta.
function Preparar-Repositorio {
  $tag = "v$versaoNova"
  if (-not (Test-Path -LiteralPath "$Destino\.git")) {
    if ((Git-Destino "init" @("init", "--quiet")) -ne 0) { return $false }
    Git-Destino "remote add" @("remote", "add", "origin", $RepoUrl) | Out-Null
  } else {
    Git-Destino "remote set-url" @("remote", "set-url", "origin", $RepoUrl) | Out-Null
  }
  Progresso 0.5 "buscando as versões publicadas"
  if ((Git-Destino "fetch" @("fetch", "--quiet", "--tags", "--force", "--prune", "origin")) -ne 0) {
    Aviso "sem acesso a $RepoUrl"
    return $false
  }
  if ((Git-Destino "rev-parse $tag" @("rev-parse", "--quiet", "--verify", "refs/tags/$tag")) -ne 0) {
    Aviso "a versão $versaoNova não tem a tag $tag publicada (versão de desenvolvimento?)"
    Remove-Item -Recurse -Force -LiteralPath "$Destino\.git" -ErrorAction SilentlyContinue
    return $false
  }
  # --force: os arquivos copiados são substituídos pelos da tag (o conteúdo é o mesmo da versão).
  Progresso 0.8 "posicionando em $tag"
  if ((Git-Destino "checkout $tag" @("checkout", "--quiet", "--force", "--detach", $tag)) -ne 0) { return $false }
  return $true
}

function Get-Instalacao {
  $r = @{ Pasta = $false; Tarefa = $false; Firewall = $false; Versao = $null; Config = $false; Processos = 0 }
  $r.Pasta = Test-Path -LiteralPath $Destino
  if ($r.Pasta) {
    $r.Config = Test-Path -LiteralPath (Join-Path $Destino "config.json")
    $pkg = Join-Path $Destino "package.json"
    if (Test-Path -LiteralPath $pkg) {
      try { $r.Versao = (Get-Content -Raw -LiteralPath $pkg | ConvertFrom-Json).version } catch { }
    }
  }
  if ((Rodar "schtasks /Query /TN $Tarefa" { schtasks /Query /TN $Tarefa }) -eq 0) { $r.Tarefa = $true }
  if ((Rodar "netsh show rule '$RegraFirewall'" { netsh advfirewall firewall show rule name="$RegraFirewall" }) -eq 0) { $r.Firewall = $true }
  $r.Processos = (Processos-Agente).Count
  return $r
}

# ═════════════════════════════ início ═════════════════════════════
Write-Host ""
Write-Host "  ══════════════════════════════════════════════════" -ForegroundColor DarkCyan
Write-Host "    REPETECO  ·  instalador do agente de replay" -ForegroundColor Cyan
Write-Host "  ══════════════════════════════════════════════════" -ForegroundColor DarkCyan
Write-Host "    origem : $Origem" -ForegroundColor DarkGray
Write-Host "    destino: $Destino" -ForegroundColor DarkGray
Write-Host "    log    : $LogFile" -ForegroundColor DarkGray
Log "Repeteco · instalação iniciada | origem=$Origem destino=$Destino porta=$Porta modo=$Modo usuário=$env:USERNAME máquina=$env:COMPUTERNAME"

# 1) Pré-requisitos e instalação existente
Passo "Verificando permissões e instalação existente"
net session *> $null
if ($LASTEXITCODE -ne 0) { Falha "Execute o PowerShell como Administrador." }
Ok "Executando como Administrador"

$origemCheia = (Resolve-Path -LiteralPath $Origem).Path.TrimEnd('\')
if ($origemCheia -eq $Destino.TrimEnd('\')) {
  Falha "O instalador está rodando de dentro de $Destino. Execute a partir da pasta pi2-replay-agent original."
}

Progresso 0.3 "procurando instalação anterior"
$inst = Get-Instalacao
$existe = $inst.Pasta -or $inst.Tarefa -or $inst.Firewall
$versaoNova = $null
try { $versaoNova = (Get-Content -Raw -LiteralPath (Join-Path $Origem "package.json") | ConvertFrom-Json).version } catch { }

$acao = "Nova"
if (-not $existe) {
  Ok "Nenhuma instalação anterior encontrada"
} else {
  Aviso "Já existe uma instalação do Repeteco neste PC:"
  Info ("pasta {0}: {1}" -f $Destino, $(if ($inst.Pasta) { "sim" + $(if ($inst.Versao) { " (versão $($inst.Versao))" } else { "" }) } else { "não" }))
  Info ("tarefa agendada '{0}': {1}" -f $Tarefa, $(if ($inst.Tarefa) { "sim" } else { "não" }))
  Info ("regra de firewall: {0}" -f $(if ($inst.Firewall) { "sim" } else { "não" }))
  Info ("agente rodando agora: {0}" -f $(if ($inst.Processos -gt 0) { "sim ($($inst.Processos) processo(s))" } else { "não" }))
  if ($versaoNova) { Info "versão que será instalada: $versaoNova" }

  $escolha = $Modo
  if ($escolha -eq "Perguntar") {
    Limpar
    Write-Host ""
    Write-Host "        [A] Atualizar   substitui o programa; mantém config, fila de envios, clipes e logs" -ForegroundColor White
    Write-Host "        [R] Reinstalar  apaga $Destino inteira (inclui replays ainda não enviados)" -ForegroundColor White
    Write-Host "        [C] Cancelar    não altera nada" -ForegroundColor White
    do { $r = "$(Read-Host '        Escolha [A/R/C]')".Trim().ToUpper() } until (@("A", "R", "C") -contains $r)
    $escolha = @{ A = "Atualizar"; R = "Reinstalar"; C = "Cancelar" }[$r]
  }
  Log "escolha: $escolha"
  if ($escolha -eq "Cancelar") {
    Limpar
    Write-Host ""
    Write-Host "  Cancelado. Nada foi alterado." -ForegroundColor Yellow
    Log "cancelado pelo usuário"
    exit 0
  }
  $acao = $escolha
  Ok "Modo: $acao"
}

# 2) Node.js
Passo "Verificando Node.js"
$node = Join-Path $env:ProgramFiles "nodejs\node.exe"
if (Test-Path $node) {
  Ok "Node.js já instalado: $node"
} else {
  Progresso 0.1 "instalando via winget (pode levar alguns minutos)"
  Rodar "winget install OpenJS.NodeJS.LTS" { winget install -e --id OpenJS.NodeJS.LTS --scope machine --accept-package-agreements --accept-source-agreements } | Out-Null
  if (-not (Test-Path $node)) { Falha "Node.js não encontrado em $node após a instalação." }
  Ok "Node.js instalado: $node"
}
$verNode = "$(& $node --version 2>&1)".Trim()
Info "versão: $verNode"
Log "node: $node ($verNode)"

# 3) ffmpeg
Passo "Verificando ffmpeg"
$ffmpeg = $null
$cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($cmd) { $ffmpeg = $cmd.Source }
if (-not $ffmpeg -and (Test-Path "$Destino\bin\ffmpeg.exe") -and $acao -ne "Reinstalar") {
  $ffmpeg = "$Destino\bin\ffmpeg.exe"   # já veio de uma instalação anterior
}
if ($ffmpeg) {
  Ok "ffmpeg já disponível: $ffmpeg"
} else {
  Progresso 0.1 "instalando via winget (pode levar alguns minutos)"
  # --scope machine: o pacote é portátil, e o winget recusa instalá-lo no escopo do usuário quando
  # está elevado (código -1978335107).
  $codigo = Rodar "winget install Gyan.FFmpeg" { winget install -e --id Gyan.FFmpeg --scope machine --accept-package-agreements --accept-source-agreements }
  Progresso 0.8 "localizando ffmpeg.exe"
  $busca = @("$env:ProgramFiles\WinGet\Packages", "$env:LOCALAPPDATA\Microsoft\WinGet\Packages")
  $achado = Get-ChildItem -Path $busca -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($achado) { $ffmpeg = $achado.FullName }
  if (-not $ffmpeg) { Falha "ffmpeg não encontrado após a instalação (winget: código $codigo; veja o log)." }
  Ok "ffmpeg instalado: $ffmpeg"
}
Log "ffmpeg: $ffmpeg"

# 4) Configuração: a janela monta o config.json. Sem janela (-Modo informado ou PowerShell
#    restrito), vale o config.json da origem ou, numa atualização, o já instalado.
Passo "Configurando o agente"
$cfgOrigem = Join-Path $Origem "config.json"
$cfgInstalado = Join-Path $Destino "config.json"
$usarCfgExistente = $false
$janelaOk = $false
if ($Modo -eq "Perguntar") {
  Progresso 0.3 "aguardando a janela de configuração"
  $atual = $(if (Test-Path -LiteralPath $cfgInstalado) { $cfgInstalado } else { $cfgOrigem })
  $script:CfgJanela = Join-Path $env:TEMP "repeteco-config-novo.json"
  try {
    . (Join-Path $PSScriptRoot "configure.ps1")
    $salvou = Show-ConfigForm -Node $node -SetupJs (Join-Path $Origem "src\setup.js") -Ffmpeg $ffmpeg -CurrentFile $atual -OutFile $script:CfgJanela
    $janelaOk = $true
  } catch {
    Aviso "não foi possível abrir a janela de configuração; usando o config.json"
    Log "janela de configuração: $($_.Exception.Message)"
  }
  if ($janelaOk -and -not $salvou) {
    Remover-CfgJanela
    Limpar
    Write-Host ""
    Write-Host "  Cancelado. O agente não foi alterado." -ForegroundColor Yellow
    Log "cancelado na janela de configuração"
    exit 0
  }
}
if ($janelaOk) {
  # A janela segue aberta, agora com o progresso da instalação.
  try {
    $script:BaseJanela = $script:Pct
    $script:Janela = Start-ProgressWindow
  } catch { Log "janela de progresso: $($_.Exception.Message)" }
  $cfgOrigem = $script:CfgJanela
  Ok "configuração preenchida na janela"
} elseif (Test-Path -LiteralPath $cfgOrigem) {
  Ok "config.json encontrado"
} elseif ($acao -eq "Atualizar" -and $inst.Config) {
  $usarCfgExistente = $true
  Ok "config.json: mantendo o que já está em $Destino"
} else {
  Falha "Crie o config.json em $Origem (copie de config.example.json e preencha api_url, agent_token e codigo_arena)."
}
# Firewall, tarefa de atualização e verificação usam a porta configurada.
if (-not $PSBoundParameters.ContainsKey("Porta")) {
  $arquivo = $(if ($usarCfgExistente) { $cfgInstalado } else { $cfgOrigem })
  try {
    $p = (Get-Content -Raw -LiteralPath $arquivo -Encoding UTF8 | ConvertFrom-Json).listen_port
    if ($p) { $Porta = [int]$p }
  } catch { Aviso "não foi possível ler a porta do config.json; usando $Porta" }
}
Log "porta: $Porta"

# 5) Para o agente (se estiver rodando) e copia os arquivos
Passo "Copiando arquivos para $Destino"
Progresso 0.05 "encerrando o agente"
if ($inst.Tarefa) { Desativar-Tarefa $Tarefa }
if ((Rodar "schtasks /Query /TN $TarefaUpdate" { schtasks /Query /TN $TarefaUpdate }) -eq 0) { Desativar-Tarefa $TarefaUpdate }
$parados = Parar-Agente
if ($parados -gt 0) { Info "agente anterior encerrado ($parados processo(s))" }

# Se o ffmpeg de origem for o da própria pasta de destino, guarda uma cópia antes de mexer nela.
$ffmpegTmp = $null
if ($ffmpeg -like "$Destino\*") {
  $ffmpegTmp = Join-Path $env:TEMP "repeteco-ffmpeg.exe"
  Copy-Item -Force -LiteralPath $ffmpeg -Destination $ffmpegTmp
  $ffmpeg = $ffmpegTmp
}
$cfgTmp = $null
if ($usarCfgExistente) {
  $cfgTmp = Join-Path $env:TEMP "repeteco-config.json"
  Copy-Item -Force -LiteralPath (Join-Path $Destino "config.json") -Destination $cfgTmp
}

$inicioCopia = 0.1
if ($acao -eq "Reinstalar" -and (Test-Path -LiteralPath $Destino)) {
  if (-not (Apagar-Pasta $Destino 0.1 0.5)) { Falha "Não foi possível apagar $Destino (arquivo em uso?). Feche programas que usem a pasta e tente de novo." }
  Ok "instalação anterior removida"
  $inicioCopia = 0.5
}

try {
  New-Item -ItemType Directory -Force -Path $Destino, "$Destino\bin" -ErrorAction Stop | Out-Null
  $itens = @("src", "public", "assets", "windows", "package.json", "config.example.json")
  $totalItens = $itens.Count + 2
  $i = 0
  foreach ($item in $itens) {
    Progresso ($inicioCopia + (1 - $inicioCopia) * $i / $totalItens) "copiando $item"
    Copy-Item -Recurse -Force -Path (Join-Path $Origem $item) -Destination $Destino -ErrorAction Stop
    Log "copiado: $item"
    $i++
  }
  Progresso ($inicioCopia + (1 - $inicioCopia) * $i / $totalItens) "copiando config.json"
  if ($usarCfgExistente) { Copy-Item -Force -LiteralPath $cfgTmp -Destination "$Destino\config.json" -ErrorAction Stop }
  else { Copy-Item -Force -LiteralPath $cfgOrigem -Destination "$Destino\config.json" -ErrorAction Stop }
  Log "copiado: config.json"
  $i++
  Progresso ($inicioCopia + (1 - $inicioCopia) * $i / $totalItens) "copiando bin\ffmpeg.exe"
  Copy-Item -Force -LiteralPath $ffmpeg -Destination "$Destino\bin\ffmpeg.exe" -ErrorAction Stop
  Log "copiado: bin\ffmpeg.exe"
} catch {
  Falha "Erro ao copiar: $($_.Exception.Message)"
} finally {
  if ($ffmpegTmp) { Remove-Item -Force -LiteralPath $ffmpegTmp -ErrorAction SilentlyContinue }
  if ($cfgTmp) { Remove-Item -Force -LiteralPath $cfgTmp -ErrorAction SilentlyContinue }
  Remover-CfgJanela
}
Ok "arquivos copiados"
if ($acao -eq "Atualizar") { Info "dados mantidos em $Destino\data (fila de envios, clipes e logs)" }

# Permissões: só Administradores e SYSTEM. Uma pasta criada na raiz do C:\ herda "Modificar" para
# Usuários autenticados: qualquer usuário do PC poderia alterar o código (executado como SYSTEM)
# e ler o token do config.json. SIDs em vez de nomes, que mudam com o idioma do Windows.
Progresso 0.95 "restringindo as permissões da pasta"
$c = Rodar "icacls $Destino (só Administradores e SYSTEM)" { icacls $Destino /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" /Q }
if ($c -ne 0) { Falha "não foi possível restringir as permissões de $Destino (veja o log)" }
Ok "acesso à pasta restrito a Administradores e SYSTEM"

# 6) Atualização automática: Git e repositório na tag da versão instalada
Passo "Preparando a atualização automática"
$git = $null
$cmdGit = Get-Command git -ErrorAction SilentlyContinue
if ($cmdGit) { $git = $cmdGit.Source }
elseif (Test-Path "$env:ProgramFiles\Git\cmd\git.exe") { $git = "$env:ProgramFiles\Git\cmd\git.exe" }
else {
  Progresso 0.1 "instalando o Git via winget (pode levar alguns minutos)"
  Rodar "winget install Git.Git" { winget install -e --id Git.Git --scope machine --accept-package-agreements --accept-source-agreements } | Out-Null
  if (Test-Path "$env:ProgramFiles\Git\cmd\git.exe") { $git = "$env:ProgramFiles\Git\cmd\git.exe" }
}
$autoUpdate = $false
if (-not $git) {
  Aviso "Git não encontrado: atualização automática desligada"
} else {
  Log "git: $git"
  $autoUpdate = Preparar-Repositorio
  if ($autoUpdate) { Ok "atualização automática pronta (versão v$versaoNova; verifica a cada 15 min)" }
  else { Aviso "atualização automática desligada (veja o log); o agente funciona normalmente" }
}

# 7) Energia: nunca dormir/hibernar na tomada
Passo "Ajustando energia (sem suspensão/hibernação)"
Rodar "powercfg standby-timeout-ac 0" { powercfg /change standby-timeout-ac 0 } | Out-Null
Progresso 0.25
Rodar "powercfg hibernate-timeout-ac 0" { powercfg /change hibernate-timeout-ac 0 } | Out-Null
Progresso 0.5
Rodar "powercfg disk-timeout-ac 0" { powercfg /change disk-timeout-ac 0 } | Out-Null
Progresso 0.75
Rodar "powercfg /hibernate off" { powercfg /hibernate off } | Out-Null
Ok "suspensão, hibernação e desligamento de disco desativados (na tomada)"

# 8) Firewall: botões (ESP32) na rede local
Passo "Liberando a porta $Porta no firewall (rede privada)"
Rodar "netsh delete rule '$RegraFirewall'" { netsh advfirewall firewall delete rule name="$RegraFirewall" } | Out-Null
Progresso 0.5
$c = Rodar "netsh add rule '$RegraFirewall'" { netsh advfirewall firewall add rule name="$RegraFirewall" dir=in action=allow protocol=TCP localport=$Porta profile=private,domain }
if ($c -ne 0) { Aviso "não foi possível criar a regra de firewall (veja o log)" } else { Ok "regra '$RegraFirewall' criada (TCP $Porta)" }

# 9) Tarefas agendadas: o agente inicia no boot (sem login), como SYSTEM, e é relançado se cair;
#    a atualização automática roda a cada 15 min.
Passo "Registrando as tarefas agendadas"
$c = Registrar-Tarefa $Tarefa "ReplayAgent.task.xml" @{ NODE = $node; DIR = $Destino }
if ($c -ne 0) { Falha "não foi possível criar a tarefa agendada '$Tarefa' (veja o log)" }
$script:TarefasDesativadas = @($script:TarefasDesativadas | Where-Object { $_ -ne $Tarefa })   # recriada já ativa
Ok "tarefa '$Tarefa' criada (inicia no boot, como SYSTEM)"
Progresso 0.4
if ($autoUpdate) {
  $powershell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $c = Registrar-Tarefa $TarefaUpdate "ReplayAgentUpdate.task.xml" @{ POWERSHELL = $powershell; DIR = $Destino; GIT = $git; PORTA = $Porta }
  if ($c -ne 0) { Aviso "não foi possível criar a tarefa '$TarefaUpdate' (veja o log)" } else { Ok "tarefa '$TarefaUpdate' criada (a cada 15 min)" }
  $script:TarefasDesativadas = @($script:TarefasDesativadas | Where-Object { $_ -ne $TarefaUpdate })
} elseif ((Rodar "schtasks /Query /TN $TarefaUpdate" { schtasks /Query /TN $TarefaUpdate }) -eq 0) {
  Rodar "schtasks /Delete $TarefaUpdate" { schtasks /Delete /TN $TarefaUpdate /F } | Out-Null
  $script:TarefasDesativadas = @($script:TarefasDesativadas | Where-Object { $_ -ne $TarefaUpdate })
  Info "tarefa '$TarefaUpdate' removida"
}
Progresso 0.7
$c = Rodar "schtasks /Run" { schtasks /Run /TN $Tarefa }
if ($c -ne 0) { Aviso "não foi possível iniciar a tarefa agora" } else { Ok "agente iniciado" }

# 10) Verificação
Passo "Aguardando o agente ficar pronto"
$ok = $false
$st = $null
$limite = 40
for ($s = 2; $s -le $limite; $s += 2) {
  Start-Sleep -Seconds 2
  Progresso ($s / $limite) ("{0}s de {1}s" -f $s, $limite)
  try {
    $st = Invoke-RestMethod -Uri "http://localhost:$Porta/api/status" -TimeoutSec 3
    Log "status: estado=$($st.estado) arena=$($st.arena)"
    if ($st.estado -eq "ok") { $ok = $true; break }
  } catch { Log "status: sem resposta ($s s)" }
}
if ($ok) {
  Ok "agente respondendo · arena: $($st.arena)"
  foreach ($cam in $st.cameras) {
    $linhaCam = "{0}: {1}" -f $cam.name, $(if ($cam.running) { "gravando" } else { "parado" })
    if ($cam.running) { Info $linhaCam } else { Aviso $linhaCam }
  }
} else {
  if ($st) { Aviso "estado atual: $($st.estado)" }
  Aviso "o agente ainda não ficou pronto. Veja $Destino\data\logs\agent.log"
}

# ═════════════════════════════ fim ═════════════════════════════
$dur = [int]((Get-Date) - $Inicio).TotalSeconds
if ($ok) {
  Concluir ("Repeteco instalado em {0}s" -f $dur) "Green"
  Write-Host "  Painel: http://localhost:$Porta" -ForegroundColor Green
  Log "Instalação concluída com sucesso em ${dur}s ($acao)"
} else {
  Concluir ("Instalação concluída com avisos ({0}s)" -f $dur) "Yellow"
  Log "Instalação concluída com avisos em ${dur}s ($acao)"
}
Write-Host "  Log da instalação: $LogFile" -ForegroundColor DarkGray
Write-Host "  Lembrete: na BIOS, ative 'Restore on AC Power Loss = Power On'." -ForegroundColor DarkGray
Write-Host ""
if ($script:Janela) {
  if ($ok) { Complete-ProgressWindow $script:Janela "ok" "O agente está funcionando e vai ligar junto com o PC." "http://localhost:$Porta" }
  else { Complete-ProgressWindow $script:Janela "warning" "O agente ainda não ficou pronto. Veja $Destino\data\logs\agent.log" "http://localhost:$Porta" }
}
