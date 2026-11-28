@echo off
rem Repeteco - instalacao com duplo clique. Pede permissao de administrador (UAC) sozinho.
setlocal
title Repeteco - instalacao

rem Ja e administrador? Se nao, reabre este arquivo elevado e encerra esta janela.
net session >nul 2>&1
if errorlevel 1 (
  echo Solicitando permissao de administrador...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

rem A janela elevada abre em System32; volta para a pasta deste arquivo.
cd /d "%~dp0"

rem Remove o bloqueio de "arquivo baixado da internet" (substitui o Unblock-File manual).
powershell -NoProfile -Command "Get-ChildItem -LiteralPath '%~dp0' -Recurse | Unblock-File" >nul 2>&1

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\install.ps1"

echo.
pause
