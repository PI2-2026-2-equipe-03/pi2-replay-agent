# Repeteco · funções compartilhadas pelo instalador e pela remoção (carregadas com ". common.ps1").
#
# Quem carrega define antes: $Destino (pasta do agente), $Tarefa (nome da tarefa agendada) e
# $script:Total (número de passos). Depois chama Iniciar-Log e usa Passo/Ok/Info/Aviso/Falha.
# Se o script definir a função Ao-Falhar, Falha a chama antes de encerrar.
# - Escrito para funcionar em "Constrained Language Mode" (só cmdlets e comandos nativos).

# ───────────────────────────── log em arquivo ─────────────────────────────
# Fica fora da pasta de instalação, para sobreviver a uma remoção.
function Iniciar-Log([string]$prefixo) {
  $dir = Join-Path $env:ProgramData "Repeteco\logs"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $script:LogFile = Join-Path $dir ("{0}-{1}.log" -f $prefixo, (Get-Date -Format "yyyyMMdd-HHmmss"))
}

function Log([string]$m) {
  Add-Content -Path $script:LogFile -Value ("{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m) -Encoding UTF8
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
$script:Atual = 0
$script:Pct = 0
$script:MsgPasso = ""
$script:Texto = ""
$script:BarraVisivel = $false
$script:Largura = 79
try { $w = $Host.UI.RawUI.WindowSize.Width; if ($w -gt 30) { $script:Largura = $w - 1 } } catch { }

# Parte inteira de um número não negativo. [math]::Floor não é permitido em Constrained Language Mode.
function Piso([double]$x) {
  return [int]($x - ($x % 1))
}

function Barra([int]$pct, [int]$largura = 28) {
  if ($pct -lt 0) { $pct = 0 }; if ($pct -gt 100) { $pct = 100 }
  $cheio = Piso ($pct * $largura / 100)
  return ("█" * $cheio) + ("░" * ($largura - $cheio))
}
# Janela de progresso (configure.ps1), quando aberta: recebe o andamento a partir do ponto em que
# ela apareceu ($script:BaseJanela), para a barra começar do zero.
$script:Janela = $null
$script:BaseJanela = 0
function Atualizar-Janela {
  if (-not $script:Janela) { return }
  $script:Janela.State.Percent = Piso ((($script:Pct - $script:BaseJanela) * 100) / (100 - $script:BaseJanela))
  $script:Janela.State.Text = $script:Texto
}
function Desenhar {
  $linha = "  {0} {1,3}%  {2}" -f (Barra $script:Pct), $script:Pct, $script:Texto
  if ($linha.Length -gt $script:Largura) { $linha = $linha.Substring(0, $script:Largura) }
  Write-Host ("`r" + $linha.PadRight($script:Largura)) -NoNewline -ForegroundColor Cyan
  $script:BarraVisivel = $true
  Atualizar-Janela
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
  $script:Pct = Piso ((($script:Atual - 1) + $fracao) * 100 / $script:Total)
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
function Aviso([string]$m) {
  if ($script:Janela) { $script:Janela.State.Warnings += "• $m`r`n" }
  Log "AVISO $m"; Linha "        ! $m" "Yellow"
}
# $script:Operacao: nome da operação nas mensagens ("Instalação", "Remoção").
function Falha([string]$m) {
  Log "ERRO  $m"
  Log "$($script:Operacao) interrompida."
  if (Test-Path function:Ao-Falhar) { Ao-Falhar }
  Limpar
  Write-Host "        × $m" -ForegroundColor Red
  Write-Host ""
  Write-Host "  $($script:Operacao) interrompida. Log completo: $($script:LogFile)" -ForegroundColor Red
  if ($script:Janela) { Complete-ProgressWindow $script:Janela "failed" "$m`r`n`r`nLog completo: $($script:LogFile)" }
  exit 1
}
# Fixa a barra em 100% com a mensagem final.
function Concluir([string]$msg, [string]$cor = "Green") {
  Limpar
  Write-Host ""
  Write-Host ("  {0} 100%  {1}" -f (Barra 100), $msg) -ForegroundColor $cor
}

# ───────────────────────────── agente ─────────────────────────────
# Processos do agente (node e ffmpeg) que rodam a partir da pasta de instalação.
function Processos-Agente {
  return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'ffmpeg.exe'" -ErrorAction SilentlyContinue |
    Where-Object { ($_.CommandLine -like "*$Destino\*") -or ($_.ExecutablePath -like "$Destino\*") })
}

# Encerra a tarefa e os processos do agente; devolve quantos processos foram encerrados.
function Parar-Agente {
  Rodar "schtasks /End /TN $Tarefa" { schtasks /End /TN $Tarefa } | Out-Null
  $n = 0
  foreach ($p in (Processos-Agente)) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    Log ("processo encerrado: {0} (pid {1})" -f $p.Name, $p.ProcessId)
    $n++
  }
  if ($n -gt 0) { Start-Sleep -Seconds 2 }  # dá tempo para o Windows liberar os arquivos
  return $n
}

# Apaga a pasta avançando a barra de $de até $ate (fração do passo atual);
# tenta de novo se algum arquivo ainda estiver em uso. Devolve $true se a pasta sumiu.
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
