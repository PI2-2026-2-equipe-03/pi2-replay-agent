# Repeteco · instala o agente de replay no PC da arena.
#
# Uso: duplo clique em install.cmd (pede permissão de administrador sozinho), ou
#   PowerShell como Administrador, dentro da pasta pi2-replay-agent:
#   powershell -ExecutionPolicy Bypass -File .\windows\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\windows\install.ps1 -Modo Atualizar     # sem perguntas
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
$RegraFirewall = "Repeteco Replay Agent"
$RegrasAntigas = @("Replay Agent")
$Inicio = Get-Date

# ───────────────────────────── log em arquivo ─────────────────────────────
$LogDir = Join-Path $env:ProgramData "Repeteco\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir ("install-{0}.log" -f (Get-Date -Format "yyyyMMdd-HHmmss"))

function Log([string]$m) {
  Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m) -Encoding UTF8
}

# Executa um comando nativo, manda a saída para o log (não para a tela) e devolve o código de saída.
function Rodar([string]$desc, [scriptblock]$bloco) {
  Log "EXEC  $desc"
  $saida = & $bloco 2>&1
  $codigo = $LASTEXITCODE
  foreach ($l in $saida) { if ("$l".Trim()) { Log "      $l" } }
  Log "      (código de saída: $codigo)"
  return $codigo
}

# ───────────────────────────── saída na tela ─────────────────────────────
# Uma única barra de progresso, sempre na última linha. As mensagens aparecem acima dela:
# cada mensagem apaga a barra, é escrita, e a barra é redesenhada embaixo.
$script:Total = 8
$script:Atual = 0
$script:Pct = 0
$script:MsgPasso = ""
$script:Texto = ""
$script:BarraVisivel = $false
$script:Largura = 79
try { $w = $Host.UI.RawUI.WindowSize.Width; if ($w -gt 30) { $script:Largura = $w - 1 } } catch { }

function Barra([int]$pct, [int]$largura = 28) {
  if ($pct -lt 0) { $pct = 0 }; if ($pct -gt 100) { $pct = 100 }
  $cheio = [int][math]::Floor($pct * $largura / 100)
  return ("█" * $cheio) + ("░" * ($largura - $cheio))
}
function Desenhar {
  $linha = "  {0} {1,3}%  {2}" -f (Barra $script:Pct), $script:Pct, $script:Texto
  if ($linha.Length -gt $script:Largura) { $linha = $linha.Substring(0, $script:Largura) }
  Write-Host ("`r" + $linha.PadRight($script:Largura)) -NoNewline -ForegroundColor Cyan
  $script:BarraVisivel = $true
}
function Limpar {
  if ($script:BarraVisivel) {
    Write-Host ("`r" + (" " * $script:Largura) + "`r") -NoNewline
    $script:BarraVisivel = $false
  }
}
function Linha([string]$texto, [string]$cor = "Gray") {
  Limpar
  Write-Host $texto -ForegroundColor $cor
  Desenhar
}
# Avança a barra dentro do passo atual (fracao de 0 a 1) e mostra um detalhe ao lado.
function Progresso([double]$fracao, [string]$detalhe = "") {
  if ($fracao -lt 0) { $fracao = 0 }; if ($fracao -gt 1) { $fracao = 1 }
  $script:Pct = [int][math]::Floor((($script:Atual - 1) + $fracao) * 100 / $script:Total)
  $script:Texto = $(if ($detalhe) { "$($script:MsgPasso) · $detalhe" } else { $script:MsgPasso })
  Desenhar
}
function Passo([string]$msg) {
  $script:Atual++
  $script:MsgPasso = $msg
  Log ("PASSO {0}/{1}: {2}" -f $script:Atual, $script:Total, $msg)
  Limpar
  Write-Host ""
  Write-Host ("  [{0}/{1}] {2}" -f $script:Atual, $script:Total, $msg) -ForegroundColor White
  Progresso 0
}
function Ok([string]$m)    { Log "OK    $m"; Linha "        √ $m" "Green" }
function Info([string]$m)  { Log "INFO  $m"; Linha "        · $m" "Gray" }
function Aviso([string]$m) { Log "AVISO $m"; Linha "        ! $m" "Yellow" }
function Falha([string]$m) {
  Log "ERRO  $m"
  Log "Instalação interrompida."
  Reativar-Tarefa
  Limpar
  Write-Host "        × $m" -ForegroundColor Red
  Write-Host ""
  Write-Host "  Instalação interrompida. Log completo: $LogFile" -ForegroundColor Red
  exit 1
}
# Fixa a barra em 100% com a mensagem final.
function Concluir([string]$msg, [string]$cor = "Green") {
  Limpar
  Write-Host ""
  Write-Host ("  {0} 100%  {1}" -f (Barra 100), $msg) -ForegroundColor $cor
}

# ───────────────────────────── utilitários ─────────────────────────────
# A tarefa fica desativada enquanto os arquivos são trocados: a vigia (a cada minuto) não pode
# iniciar o agente no meio da cópia. Uma falha no meio do caminho reativa a tarefa.
$script:TarefaDesativada = $false
function Desativar-Tarefa {
  if ((Rodar "schtasks /Change /DISABLE" { schtasks /Change /TN $Tarefa /DISABLE }) -eq 0) { $script:TarefaDesativada = $true }
}
function Reativar-Tarefa {
  if (-not $script:TarefaDesativada) { return }
  Rodar "schtasks /Change /ENABLE" { schtasks /Change /TN $Tarefa /ENABLE } | Out-Null
  $script:TarefaDesativada = $false
}

function Parar-Agente {
  Rodar "schtasks /End /TN $Tarefa" { schtasks /End /TN $Tarefa } | Out-Null
  $n = 0
  $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'ffmpeg.exe'" -ErrorAction SilentlyContinue |
    Where-Object { ($_.CommandLine -like "*$Destino\*") -or ($_.ExecutablePath -like "$Destino\*") }
  foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    Log ("processo encerrado: {0} (pid {1})" -f $p.Name, $p.ProcessId)
    $n++
  }
  if ($n -gt 0) { Start-Sleep -Seconds 2 }  # dá tempo para o Windows liberar os arquivos
  return $n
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
  foreach ($nome in @($RegraFirewall) + $RegrasAntigas) {
    if ((Rodar "netsh show rule '$nome'" { netsh advfirewall firewall show rule name="$nome" }) -eq 0) { $r.Firewall = $true }
  }
  $r.Processos = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'ffmpeg.exe'" -ErrorAction SilentlyContinue |
    Where-Object { ($_.CommandLine -like "*$Destino\*") -or ($_.ExecutablePath -like "$Destino\*") }).Count
  return $r
}

# Apaga a pasta avançando a barra de $de até $ate (fração do passo atual);
# tenta de novo se algum arquivo ainda estiver em uso.
function Apagar-Pasta([string]$pasta, [double]$de = 0, [double]$ate = 1) {
  Set-Location -Path $env:SystemDrive\   # não pode estar "dentro" da pasta que vai ser apagada
  $arquivos = @(Get-ChildItem -LiteralPath $pasta -Recurse -Force -File -ErrorAction SilentlyContinue)
  $n = $arquivos.Count
  Log "apagando $pasta ($n arquivos)"
  $i = 0
  foreach ($a in $arquivos) {
    $i++
    try { Remove-Item -LiteralPath $a.FullName -Force -ErrorAction Stop }
    catch { Log "      não apagou: $($a.FullName) ($($_.Exception.Message))" }
    if (($i % 20 -eq 0) -or ($i -eq $n)) {
      Progresso ($de + ($ate - $de) * $i / $n) ("apagando {0}/{1} arquivos" -f $i, $n)
    }
  }
  for ($t = 1; $t -le 3 -and (Test-Path -LiteralPath $pasta); $t++) {
    Remove-Item -LiteralPath $pasta -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $pasta) {
      Log "      pasta ainda existe; tentativa $t de 3"
      Parar-Agente | Out-Null
      Start-Sleep -Seconds 2
    }
  }
  return -not (Test-Path -LiteralPath $pasta)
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

# config.json: vem da origem; numa atualização, se a origem não tiver, mantém o que já está instalado.
$cfgOrigem = Join-Path $Origem "config.json"
$usarCfgExistente = $false
if (-not (Test-Path -LiteralPath $cfgOrigem)) {
  if ($acao -eq "Atualizar" -and $inst.Config) {
    $usarCfgExistente = $true
    Ok "config.json: mantendo o que já está em $Destino"
  } else {
    Falha "Crie o config.json em $Origem (copie de config.example.json e preencha api_url, agent_token e codigo_arena)."
  }
} else {
  Ok "config.json encontrado"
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
  Rodar "winget install Gyan.FFmpeg" { winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements } | Out-Null
  Progresso 0.8 "localizando ffmpeg.exe"
  $busca = @("$env:ProgramFiles\WinGet\Packages", "$env:LOCALAPPDATA\Microsoft\WinGet\Packages")
  $achado = Get-ChildItem -Path $busca -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($achado) { $ffmpeg = $achado.FullName }
  if (-not $ffmpeg) { Falha "ffmpeg não encontrado após a instalação." }
  Ok "ffmpeg instalado: $ffmpeg"
}
Log "ffmpeg: $ffmpeg"

# 4) Para o agente (se estiver rodando) e copia os arquivos
Passo "Copiando arquivos para $Destino"
Progresso 0.05 "encerrando o agente"
if ($inst.Tarefa) { Desativar-Tarefa }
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

# 5) Energia: nunca dormir/hibernar na tomada
Passo "Ajustando energia (sem suspensão/hibernação)"
Rodar "powercfg standby-timeout-ac 0" { powercfg /change standby-timeout-ac 0 } | Out-Null
Progresso 0.25
Rodar "powercfg hibernate-timeout-ac 0" { powercfg /change hibernate-timeout-ac 0 } | Out-Null
Progresso 0.5
Rodar "powercfg disk-timeout-ac 0" { powercfg /change disk-timeout-ac 0 } | Out-Null
Progresso 0.75
Rodar "powercfg /hibernate off" { powercfg /hibernate off } | Out-Null
Ok "suspensão, hibernação e desligamento de disco desativados (na tomada)"

# 6) Firewall: botões (ESP32) na rede local
Passo "Liberando a porta $Porta no firewall (rede privada)"
foreach ($nome in @($RegraFirewall) + $RegrasAntigas) {
  Rodar "netsh delete rule '$nome'" { netsh advfirewall firewall delete rule name="$nome" } | Out-Null
}
Progresso 0.5
$c = Rodar "netsh add rule '$RegraFirewall'" { netsh advfirewall firewall add rule name="$RegraFirewall" dir=in action=allow protocol=TCP localport=$Porta profile=private,domain }
if ($c -ne 0) { Aviso "não foi possível criar a regra de firewall (veja o log)" } else { Ok "regra '$RegraFirewall' criada (TCP $Porta)" }

# 7) Tarefa agendada: inicia no boot (sem login), como SYSTEM, e é relançada se cair
Passo "Registrando a tarefa agendada '$Tarefa'"
$xml = Get-Content -Raw -Path "$Origem\windows\ReplayAgent.task.xml"
$xml = $xml -replace '__NODE__', $node -replace '__DIR__', $Destino
$tmp = Join-Path $env:TEMP "ReplayAgent.task.xml"
Set-Content -Path $tmp -Value $xml -Encoding Unicode
$c = Rodar "schtasks /Create" { schtasks /Create /TN $Tarefa /XML $tmp /F }
Remove-Item $tmp -Force -ErrorAction SilentlyContinue
if ($c -ne 0) { Falha "não foi possível criar a tarefa agendada (veja o log)" }
$script:TarefaDesativada = $false   # a tarefa recriada já nasce ativa
Ok "tarefa criada (inicia no boot, como SYSTEM)"
Progresso 0.6
$c = Rodar "schtasks /Run" { schtasks /Run /TN $Tarefa }
if ($c -ne 0) { Aviso "não foi possível iniciar a tarefa agora" } else { Ok "agente iniciado" }

# 8) Verificação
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
