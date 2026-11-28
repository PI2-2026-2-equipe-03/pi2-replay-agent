# Repeteco · remove o agente de replay deste PC.
#
# Uso: duplo clique em Desinstalar.cmd (pede permissão de administrador sozinho), ou
#   PowerShell como Administrador:
#   powershell -ExecutionPolicy Bypass -File .\windows\uninstall.ps1
#   powershell -ExecutionPolicy Bypass -File .\windows\uninstall.ps1 -Forcar     # sem confirmação
#
# Remove: tarefa agendada, regra de firewall, processos do agente e a pasta de instalação
# (padrão C:\ReplayAgent), se existir.
# Log de cada execução: C:\ProgramData\Repeteco\logs\uninstall-AAAAMMDD-HHMMSS.log
param(
  [string]$Destino = "C:\ReplayAgent",
  [switch]$Forcar
)

$ErrorActionPreference = "Continue"
$Tarefa = "ReplayAgent"
$Regras = @("Repeteco Replay Agent", "Replay Agent")   # nome atual e o antigo
$Inicio = Get-Date

# ───────────────────────────── log em arquivo ─────────────────────────────
# Fica fora da pasta de instalação, para sobreviver à remoção.
$LogDir = Join-Path $env:ProgramData "Repeteco\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir ("uninstall-{0}.log" -f (Get-Date -Format "yyyyMMdd-HHmmss"))

function Log([string]$m) {
  Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m) -Encoding UTF8
}
function Rodar([string]$desc, [scriptblock]$bloco) {
  Log "EXEC  $desc"
  $saida = & $bloco 2>&1
  $codigo = $LASTEXITCODE
  foreach ($l in $saida) { if ("$l".Trim()) { Log "      $l" } }
  Log "      (código de saída: $codigo)"
  return $codigo
}

# ───────────────────────────── saída na tela ─────────────────────────────
# Uma única barra de progresso, sempre na última linha. As mensagens aparecem acima dela.
$script:Total = 5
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
  Limpar
  Write-Host "        × $m" -ForegroundColor Red
  Write-Host ""
  Write-Host "  Remoção interrompida. Log completo: $LogFile" -ForegroundColor Red
  exit 1
}
function Concluir([string]$msg, [string]$cor = "Green") {
  Limpar
  Write-Host ""
  Write-Host ("  {0} 100%  {1}" -f (Barra 100), $msg) -ForegroundColor $cor
}

function Processos-Agente {
  return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'ffmpeg.exe'" -ErrorAction SilentlyContinue |
    Where-Object { ($_.CommandLine -like "*$Destino\*") -or ($_.ExecutablePath -like "$Destino\*") })
}

# ═════════════════════════════ início ═════════════════════════════
Write-Host ""
Write-Host "  ══════════════════════════════════════════════════" -ForegroundColor DarkCyan
Write-Host "    REPETECO  ·  remoção do agente de replay" -ForegroundColor Cyan
Write-Host "  ══════════════════════════════════════════════════" -ForegroundColor DarkCyan
Write-Host "    pasta: $Destino" -ForegroundColor DarkGray
Write-Host "    log  : $LogFile" -ForegroundColor DarkGray
Log "Repeteco · remoção iniciada | destino=$Destino forcar=$Forcar usuário=$env:USERNAME máquina=$env:COMPUTERNAME"

# 1) Verificação
Passo "Verificando o que está instalado"
net session *> $null
if ($LASTEXITCODE -ne 0) { Falha "Execute o PowerShell como Administrador." }

$temPasta = Test-Path -LiteralPath $Destino
Progresso 0.2 "tarefa agendada"
$temTarefa = (Rodar "schtasks /Query" { schtasks /Query /TN $Tarefa }) -eq 0
Progresso 0.4 "firewall"
$regrasAchadas = @()
foreach ($nome in $Regras) {
  if ((Rodar "netsh show rule '$nome'" { netsh advfirewall firewall show rule name="$nome" }) -eq 0) { $regrasAchadas += $nome }
}
Progresso 0.6 "processos"
$procs = Processos-Agente

$qtdArquivos = 0
$tamanhoMB = 0
if ($temPasta) {
  Progresso 0.8 "contando arquivos"
  $todos = @(Get-ChildItem -LiteralPath $Destino -Recurse -Force -File -ErrorAction SilentlyContinue)
  $qtdArquivos = $todos.Count
  $soma = ($todos | Measure-Object -Property Length -Sum).Sum
  if ($soma) { $tamanhoMB = [math]::Round($soma / 1MB, 1) }
}

Info ("pasta {0}: {1}" -f $Destino, $(if ($temPasta) { "sim ($qtdArquivos arquivos, $tamanhoMB MB)" } else { "não existe" }))
Info ("tarefa agendada '{0}': {1}" -f $Tarefa, $(if ($temTarefa) { "sim" } else { "não" }))
Info ("regra de firewall: {0}" -f $(if ($regrasAchadas.Count) { $regrasAchadas -join ", " } else { "não" }))
Info ("agente rodando: {0}" -f $(if ($procs.Count) { "sim ($($procs.Count) processo(s))" } else { "não" }))

if (-not ($temPasta -or $temTarefa -or $regrasAchadas.Count -or $procs.Count)) {
  Concluir "Nada para remover: o Repeteco não está instalado." "Green"
  Log "nada para remover"
  Write-Host ""
  exit 0
}

if ($temPasta -and -not $Forcar) {
  Aviso "A pasta $Destino será APAGADA, incluindo clipes, logs e replays ainda não enviados."
  Limpar
  $r = "$(Read-Host '        Confirmar a remoção? [S/N]')".Trim().ToUpper()
  if ($r -ne "S") {
    Write-Host ""
    Write-Host "  Cancelado. Nada foi alterado." -ForegroundColor Yellow
    Log "cancelado pelo usuário"
    exit 0
  }
  Log "confirmado pelo usuário"
}

# 2) Encerra o agente
Passo "Encerrando o agente"
Rodar "schtasks /End" { schtasks /End /TN $Tarefa } | Out-Null
Progresso 0.5
$n = 0
foreach ($p in (Processos-Agente)) {
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  Log ("processo encerrado: {0} (pid {1})" -f $p.Name, $p.ProcessId)
  $n++
}
if ($n -gt 0) { Start-Sleep -Seconds 2; Ok "$n processo(s) encerrado(s)" } else { Ok "nenhum processo em execução" }

# 3) Tarefa agendada
Passo "Removendo a tarefa agendada '$Tarefa'"
if ($temTarefa) {
  if ((Rodar "schtasks /Delete" { schtasks /Delete /TN $Tarefa /F }) -eq 0) { Ok "tarefa removida" }
  else { Aviso "não foi possível remover a tarefa (veja o log)" }
} else { Ok "tarefa não existia" }

# 4) Firewall
Passo "Removendo a regra de firewall"
if ($regrasAchadas.Count) {
  foreach ($nome in $regrasAchadas) {
    if ((Rodar "netsh delete rule '$nome'" { netsh advfirewall firewall delete rule name="$nome" }) -eq 0) { Ok "regra '$nome' removida" }
    else { Aviso "não foi possível remover a regra '$nome'" }
  }
} else { Ok "regra não existia" }

# 5) Pasta de instalação
Passo "Apagando a pasta $Destino"
$sobrou = @()
if (-not $temPasta) {
  Ok "pasta não existia"
} else {
  Set-Location -Path $env:SystemDrive\   # não pode estar "dentro" da pasta que vai ser apagada
  $arquivos = @(Get-ChildItem -LiteralPath $Destino -Recurse -Force -File -ErrorAction SilentlyContinue)
  $total = $arquivos.Count
  $i = 0
  foreach ($a in $arquivos) {
    $i++
    try { Remove-Item -LiteralPath $a.FullName -Force -ErrorAction Stop }
    catch { Log "      não apagou: $($a.FullName) ($($_.Exception.Message))" }
    if (($i % 20 -eq 0) -or ($i -eq $total)) {
      Progresso (0.95 * $i / $total) ("{0}/{1} arquivos" -f $i, $total)
    }
  }

  # Pastas vazias e qualquer arquivo que estava em uso: até 3 tentativas.
  for ($t = 1; $t -le 3 -and (Test-Path -LiteralPath $Destino); $t++) {
    Remove-Item -LiteralPath $Destino -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $Destino) {
      Log "pasta ainda existe; tentativa $t de 3"
      foreach ($p in (Processos-Agente)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Seconds 2
    }
  }
  if (Test-Path -LiteralPath $Destino) {
    $sobrou = @(Get-ChildItem -LiteralPath $Destino -Recurse -Force -File -ErrorAction SilentlyContinue)
    Aviso ("não foi possível apagar tudo: {0} arquivo(s) em uso. Reinicie o PC e rode de novo." -f $sobrou.Count)
    foreach ($f in ($sobrou | Select-Object -First 5)) { Info $f.FullName }
    foreach ($f in $sobrou) { Log "      restou: $($f.FullName)" }
  } else {
    Ok "pasta apagada ($total arquivos, $tamanhoMB MB)"
  }
}

# ═════════════════════════════ fim ═════════════════════════════
$dur = [int]((Get-Date) - $Inicio).TotalSeconds
if ($sobrou.Count -eq 0) {
  Concluir ("Repeteco removido em {0}s" -f $dur) "Green"
  Log "Remoção concluída com sucesso em ${dur}s"
} else {
  Concluir ("Remoção concluída com avisos ({0}s)" -f $dur) "Yellow"
  Log "Remoção concluída com avisos em ${dur}s"
}
Write-Host "  Log da remoção: $LogFile" -ForegroundColor DarkGray
Write-Host ""
