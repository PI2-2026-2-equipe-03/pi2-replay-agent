# Repeteco · atualização automática do agente (executada pela tarefa agendada ReplayAgentUpdate).
#
# A cada execução: busca as tags no GitHub e, se houver uma versão (vX.Y.Z) mais nova que a
# instalada, espera o agente ficar ocioso, troca o código e reinicia o agente. Se o agente novo não
# responder com a versão esperada, volta para a anterior e não tenta mais aquela versão.
#
# Uso (a tarefa já chama assim; também serve para testar, como Administrador):
#   powershell -ExecutionPolicy Bypass -File C:\ReplayAgent\windows\update.ps1 -Git "C:\Program Files\Git\cmd\git.exe"
#
# - Só atualiza uma instalação que é um repositório Git (o instalador prepara isso).
# - config.json, data\ e bin\ ficam fora do controle de versão e não são tocados.
# - Mudanças no instalador (tarefas, firewall, energia) continuam exigindo rodar o install.cmd.
# - Escrito para funcionar em "Constrained Language Mode" (só cmdlets e comandos nativos).
# - Log: C:\ProgramData\Repeteco\logs\update.log
param(
  [string]$Git = "git",
  [string]$Destino = (Split-Path -Parent $PSScriptRoot),
  [int]$Porta = 8080,
  [int]$MinutosSemClique = 10,
  [string]$Tarefa = "ReplayAgent"
)

$ErrorActionPreference = "Continue"
$script:Operacao = "Atualização"
$script:Total = 1
. (Join-Path $PSScriptRoot "common.ps1")

# Um único arquivo de log (a tarefa roda a cada 15 min), com um anterior guardado acima de 1 MB.
$logDir = Join-Path $env:ProgramData "Repeteco\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$script:LogFile = Join-Path $logDir "update.log"
if ((Test-Path -LiteralPath $script:LogFile) -and ((Get-Item -LiteralPath $script:LogFile).Length -gt 1MB)) {
  Move-Item -Force -LiteralPath $script:LogFile -Destination "$($script:LogFile).1"
}

# Versão que falhou numa tentativa anterior: não é tentada de novo (até sair uma mais nova).
$arquivoFalha = Join-Path $Destino "data\update-falhou.txt"

# git no repositório da instalação. safe.directory: a pasta pertence aos Administradores e a
# tarefa roda como SYSTEM; o Git recusaria o repositório por ser de outro dono.
function GitSaida([string[]]$argumentos) {
  $saida = & $Git -c safe.directory=* -C $Destino @argumentos 2>$null
  if ($LASTEXITCODE -ne 0) { return $null }
  return "$saida".Trim()
}
function GitRodar([string]$desc, [string[]]$argumentos) {
  return Rodar "git $desc" { & $Git -c safe.directory=* -C $Destino @argumentos }
}

function Status-Agente {
  try { return Invoke-RestMethod -Uri "http://localhost:$Porta/api/status" -TimeoutSec 3 } catch { return $null }
}

# Inicia o agente e espera responder com a versão esperada (até 90 s). Sem $versao, basta responder
# (versões anteriores à 0.5.0 não informam a versão no status).
function Iniciar-E-Conferir([string]$versao) {
  Rodar "schtasks /Change /ENABLE" { schtasks /Change /TN $Tarefa /ENABLE } | Out-Null
  Rodar "schtasks /Run" { schtasks /Run /TN $Tarefa } | Out-Null
  for ($s = 0; $s -lt 90; $s += 3) {
    Start-Sleep -Seconds 3
    $st = Status-Agente
    if ($st -and (-not $versao -or $st.versao -eq $versao)) { return $true }
  }
  return $false
}

# Uma execução interrompida no meio da troca (limite de tempo, reinício do PC) pode ter deixado a
# tarefa do agente desativada: garante que ela esteja ativa antes de qualquer coisa.
schtasks /Change /TN $Tarefa /ENABLE *> $null

if (-not (Test-Path -LiteralPath (Join-Path $Destino ".git"))) { exit 0 }   # instalação sem repositório

# 1) Versão mais nova publicada
if ((GitRodar "fetch" @("fetch", "--quiet", "--tags", "--force", "--prune", "origin")) -ne 0) {
  Log "sem acesso ao repositório remoto; nova tentativa na próxima execução"
  exit 0
}
$alvo = GitSaida @("tag", "--list", "v*", "--sort=-v:refname")
if ($alvo) { $alvo = ($alvo -split "\s+")[0] }
if (-not $alvo) { exit 0 }

$atual = GitSaida @("rev-parse", "HEAD")
$commitAlvo = GitSaida @("rev-parse", "$alvo^{commit}")
if (-not $atual -or -not $commitAlvo -or $atual -eq $commitAlvo) { exit 0 }   # já está na versão mais nova

if ((Test-Path -LiteralPath $arquivoFalha) -and ("$(Get-Content -Raw -LiteralPath $arquivoFalha)".Trim() -eq $alvo)) { exit 0 }

$versaoAtual = GitSaida @("describe", "--tags", "--always", "HEAD")
Log "versão nova disponível: $alvo (instalada: $versaoAtual)"

# Só avança: uma tag que não descende da versão instalada (ex.: refeita) é ignorada.
& $Git -c safe.directory=* -C $Destino merge-base --is-ancestor HEAD $commitAlvo 2>$null
if ($LASTEXITCODE -ne 0) {
  Log "$alvo não é posterior à versão instalada; ignorada"
  exit 0
}

# Arquivos do agente alterados à mão: não sobrescreve.
$alterados = GitSaida @("status", "--porcelain", "--untracked-files=no")
if ($alterados) {
  Log "arquivos do agente alterados localmente; atualização suspensa até a reinstalação: $alterados"
  exit 0
}

# 2) Só com o agente ocioso: sem recorte em andamento e sem clique recente.
$st = Status-Agente
if ($st) {
  $semClique = $st.segundos_desde_ultimo_clique
  if ($st.recortes_em_andamento -gt 0 -or ($null -ne $semClique -and $semClique -lt $MinutosSemClique * 60)) {
    $clique = $(if ($null -eq $semClique) { "nenhum" } else { "há $semClique s" })
    Log "agente em uso (recortes: $($st.recortes_em_andamento), último clique: $clique); atualização adiada"
    exit 0
  }
}

# 3) Troca o código com a tarefa desativada (a vigia não pode iniciar o agente no meio).
$versaoNova = $alvo.TrimStart("v")
Rodar "schtasks /Change /DISABLE" { schtasks /Change /TN $Tarefa /DISABLE } | Out-Null
Parar-Agente | Out-Null
if ((GitRodar "checkout $alvo" @("checkout", "--quiet", "--detach", $commitAlvo)) -ne 0) {
  Log "não foi possível trocar para $alvo; mantendo $versaoAtual"
  GitRodar "checkout (volta)" @("checkout", "--quiet", "--force", "--detach", $atual) | Out-Null
  Iniciar-E-Conferir "" | Out-Null
  exit 1
}

# 4) Confere o agente novo; se não responder com a versão nova, volta para a anterior.
if (Iniciar-E-Conferir $versaoNova) {
  Remove-Item -Force -LiteralPath $arquivoFalha -ErrorAction SilentlyContinue
  Log "atualizado de $versaoAtual para $alvo"
  exit 0
}

Log "o agente não respondeu com a versão $versaoNova; voltando para $versaoAtual"
Set-Content -LiteralPath $arquivoFalha -Value $alvo -Encoding UTF8
Rodar "schtasks /Change /DISABLE" { schtasks /Change /TN $Tarefa /DISABLE } | Out-Null
Parar-Agente | Out-Null
GitRodar "checkout (volta)" @("checkout", "--quiet", "--force", "--detach", $atual) | Out-Null
if (Iniciar-E-Conferir "") { Log "agente de volta em $versaoAtual" } else { Log "o agente ainda não respondeu depois da volta; veja data\logs\agent.log" }
exit 1
