# Prévia da janela de configuração e da barra de progresso, sem instalar nada.
#   powershell -ExecutionPolicy Bypass -File .\tools\configure-preview.ps1
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root "windows\configure.ps1")
$out = Join-Path $env:TEMP "repeteco-previa.json"
try {
  $saved = Show-ConfigForm -Node (Get-Command node).Source -SetupJs (Join-Path $root "src\setup.js") -Ffmpeg "ffmpeg" `
    -CurrentFile (Join-Path $root "config.json") -OutFile $out
  if (-not $saved) { return }
  $window = Start-ProgressWindow
  $steps = @("Copiando arquivos", "Preparando a atualização automática", "Ajustando energia",
    "Liberando a porta no firewall", "Registrando as tarefas", "Aguardando o agente")
  for ($i = 0; $i -lt $steps.Count; $i++) {
    $window.State.Text = "$($steps[$i]) (simulação)"
    $window.State.Percent = [int](100 * $i / $steps.Count)
    Start-Sleep -Seconds 1
  }
  Complete-ProgressWindow $window "ok" "Simulação concluída: nada foi instalado."
} finally {
  # O arquivo tem o token e a senha digitados.
  Remove-Item -Force -LiteralPath $out -ErrorAction SilentlyContinue
}
