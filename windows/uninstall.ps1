# Repeteco · remove o agente de replay deste PC.
#
# Uso: duplo clique em uninstall.cmd (pede permissão de administrador sozinho), ou
#   PowerShell como Administrador:
#   powershell -ExecutionPolicy Bypass -File .\windows\uninstall.ps1
#   powershell -ExecutionPolicy Bypass -File .\windows\uninstall.ps1 -Forcar     # sem confirmação
#
# Remove: tarefas agendadas (agente e atualização automática), regra de firewall, processos do agente e a pasta de instalação
# (padrão C:\ReplayAgent), se existir.
# Log de cada execução: C:\ProgramData\Repeteco\logs\uninstall-AAAAMMDD-HHMMSS.log
param(
  [string]$Destino = "C:\ReplayAgent",
  [switch]$Forcar
)

$ErrorActionPreference = "Continue"
$Tarefa = "ReplayAgent"
$TarefaUpdate = "ReplayAgentUpdate"
$Regras = @("Repeteco Replay Agent")
$Inicio = Get-Date

$script:Operacao = "Remoção"
$script:Total = 5
. (Join-Path $PSScriptRoot "common.ps1")
Iniciar-Log "uninstall"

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
$temTarefaUpdate = (Rodar "schtasks /Query $TarefaUpdate" { schtasks /Query /TN $TarefaUpdate }) -eq 0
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
  if ($soma) { $tamanhoMB = (Piso ($soma / 1MB * 10 + 0.5)) / 10 }
}

Info ("pasta {0}: {1}" -f $Destino, $(if ($temPasta) { "sim ($qtdArquivos arquivos, $tamanhoMB MB)" } else { "não existe" }))
Info ("tarefa agendada '{0}': {1}" -f $Tarefa, $(if ($temTarefa) { "sim" } else { "não" }))
Info ("tarefa agendada '{0}': {1}" -f $TarefaUpdate, $(if ($temTarefaUpdate) { "sim" } else { "não" }))
Info ("regra de firewall: {0}" -f $(if ($regrasAchadas.Count) { $regrasAchadas -join ", " } else { "não" }))
Info ("agente rodando: {0}" -f $(if ($procs.Count) { "sim ($($procs.Count) processo(s))" } else { "não" }))

if (-not ($temPasta -or $temTarefa -or $temTarefaUpdate -or $regrasAchadas.Count -or $procs.Count)) {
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
# Primeiro a atualização automática, para ela não trocar o código nem reiniciar o agente no meio.
if ($temTarefaUpdate) { Rodar "schtasks /End $TarefaUpdate" { schtasks /End /TN $TarefaUpdate } | Out-Null }
$n = Parar-Agente
if ($n -gt 0) { Ok "$n processo(s) encerrado(s)" } else { Ok "nenhum processo em execução" }

# 3) Tarefas agendadas
Passo "Removendo as tarefas agendadas"
foreach ($t in @(@{ Nome = $Tarefa; Existe = $temTarefa }, @{ Nome = $TarefaUpdate; Existe = $temTarefaUpdate })) {
  $nome = $t.Nome
  if (-not $t.Existe) { Ok "tarefa '$nome' não existia"; continue }
  if ((Rodar "schtasks /Delete $nome" { schtasks /Delete /TN $nome /F }) -eq 0) { Ok "tarefa '$nome' removida" }
  else { Aviso "não foi possível remover a tarefa '$nome' (veja o log)" }
}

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
  Apagar-Pasta $Destino 0 0.95 | Out-Null
  if (Test-Path -LiteralPath $Destino) {
    $sobrou = @(Get-ChildItem -LiteralPath $Destino -Recurse -Force -File -ErrorAction SilentlyContinue)
    Aviso ("não foi possível apagar tudo: {0} arquivo(s) em uso. Reinicie o PC e rode de novo." -f $sobrou.Count)
    foreach ($f in ($sobrou | Select-Object -First 5)) { Info $f.FullName }
    foreach ($f in $sobrou) { Log "      restou: $($f.FullName)" }
  } else {
    Ok "pasta apagada ($qtdArquivos arquivos, $tamanhoMB MB)"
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
