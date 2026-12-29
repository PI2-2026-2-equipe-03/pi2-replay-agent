# Repeteco · janela de configuração: monta o config.json (carregado pelo instalador com
# ". configure.ps1"). Os testes de API e DVR e a busca na rede ficam em src\setup.js.
# - Precisa do PowerShell em FullLanguage (WinForms). Em Constrained Language Mode a janela falha e
#   o instalador segue com o config.json preenchido à mão.
# - Salve em UTF-8 com BOM: sem ele, o Windows PowerShell 5.1 corrompe os acentos.

$script:DvrModels = [ordered]@{
  "Intelbras / Dahua" = "/cam/realmonitor?channel={canal}&subtype=0"
  "Hikvision"         = "/Streaming/Channels/{canal}01"
  "Outro"             = ""
}

# ───────────────────────────── arquivo ─────────────────────────────
function Read-ConfigFile([string]$path) {
  if (-not $path -or -not (Test-Path -LiteralPath $path)) { return $null }
  try { return Get-Content -Raw -LiteralPath $path -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

# Aplica os valores sobre a configuração atual, preservando os campos que a janela não mostra.
# Valor $null remove o campo (o agente usa o padrão).
function Merge-ConfigValues($config, $values) {
  if (-not $config) { $config = New-Object psobject }
  foreach ($key in $values.Keys) {
    if ($null -eq $values[$key]) { $config.PSObject.Properties.Remove($key) }
    else { $config | Add-Member -NotePropertyName $key -NotePropertyValue $values[$key] -Force }
  }
  return $config
}

function Write-ConfigFile($config, [string]$path) {
  $config | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $path -Encoding UTF8
}

# Texto digitado -> número do JSON. Vazio vira $null; texto inválido segue como está, para a
# validação do agente apontar o campo.
function ConvertTo-ConfigNumber([string]$text) {
  $clean = "$text".Trim().Replace(",", ".")
  if (-not $clean) { return $null }
  if ($clean -match '^-?\d{1,9}$') { return [int]$clean }
  if ($clean -match '^-?\d+\.\d+$') { return [double]::Parse($clean, [System.Globalization.CultureInfo]::InvariantCulture) }
  return $clean
}

# ───────────────────────────── endereço do DVR ─────────────────────────────
# Separa o dvr_rtsp_template nos campos da janela; fora dos modelos conhecidos, vira "Outro".
function Split-DvrTemplate([string]$template) {
  $parts = @{ Model = "Intelbras / Dahua"; Ip = ""; Port = "554"; User = ""; Password = ""; Template = "" }
  if (-not $template) { return $parts }
  if ($template -cmatch '^rtsp://(?:(?<user>[^:/]*):(?<pass>[^/]*)@)?(?<ip>[^/:@]+)(?::(?<port>\d+))?(?<path>/.*)$') {
    $found = $Matches
    foreach ($model in $script:DvrModels.Keys) {
      if ($script:DvrModels[$model] -and $script:DvrModels[$model] -eq $found["path"]) {
        $parts.Model = $model
        $parts.Ip = $found["ip"]
        if ($found["port"]) { $parts.Port = $found["port"] }
        $parts.User = "$($found['user'])"
        $parts.Password = "$($found['pass'])"
        return $parts
      }
    }
  }
  $parts.Model = "Outro"
  $parts.Template = $template
  return $parts
}

function Join-DvrTemplate($parts) {
  if ($parts.Model -eq "Outro") { return "$($parts.Template)".Trim() }
  $ip = "$($parts.Ip)".Trim()
  if (-not $ip) { return "" }
  # O ffmpeg lê usuário e senha como estão no endereço: estes caracteres o quebrariam.
  if ("$($parts.User)" -match '[:/?#]' -or "$($parts.Password)" -match '[/?#]') {
    throw "O usuário do DVR não pode ter : / ? #, nem a senha / ? #. Troque a senha no DVR ou use o modelo 'Outro'."
  }
  $auth = ""
  if ($parts.User) { $auth = "$($parts.User):$($parts.Password)@" }
  $port = "$($parts.Port)".Trim()
  if (-not $port) { $port = "554" }
  return "rtsp://$auth${ip}:$port$($script:DvrModels[$parts.Model])"
}

# ───────────────────────────── src\setup.js ─────────────────────────────
# Executa um comando do setup.js. A entrada (com segredos) vai pelo stdin, em UTF-8. $onWait é
# chamado enquanto o comando roda, para a janela continuar respondendo.
function Invoke-Setup([string]$node, [string]$setupJs, [string]$command, $data, [scriptblock]$onWait) {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $node
  $info.Arguments = "`"$setupJs`" $command"
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.StandardOutputEncoding = New-Object System.Text.UTF8Encoding $false
  $process = [System.Diagnostics.Process]::Start($info)
  $output = $process.StandardOutput.ReadToEndAsync()
  $bytes = (New-Object System.Text.UTF8Encoding $false).GetBytes((ConvertTo-Json -InputObject $data -Depth 10))
  $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
  $process.StandardInput.Close()
  while (-not $process.HasExited) {
    if ($onWait) { & $onWait }
    Start-Sleep -Milliseconds 50
  }
  try { $result = $output.Result | ConvertFrom-Json } catch { $result = $null }
  if (-not $result) { return New-Object psobject -Property @{ ok = $false; error = "o comando '$command' não respondeu" } }
  return $result
}

# ───────────────────────────── validação por etapa ─────────────────────────────
# Erros mostrados junto do campo antes de avançar (chave = campo). A validação definitiva é a do
# agente (loadConfig), ao instalar.
function Get-StepErrors([string]$step, $values) {
  $errors = [ordered]@{}
  if ($step -eq "server") {
    if ("$($values.api_url)".Trim() -notmatch '^https?://[^\s/]+') { $errors.api_url = "Informe o endereço completo, começando por https://" }
    if (-not "$($values.agent_token)".Trim()) { $errors.agent_token = "Cole o token da arena." }
    if ("$($values.codigo_arena)".Trim() -notmatch '^ARENA-[2-9A-HJ-NP-Z]{4}$') { $errors.codigo_arena = "Use o formato ARENA-XXXX (sem 0, O, 1 e I)." }
  }
  if ($step -eq "dvr") {
    if ($values.Model -eq "Outro") {
      if ("$($values.Template)".Trim() -and "$($values.Template)".Trim() -notmatch '^rtsp://') { $errors.template = "O endereço deve começar por rtsp://" }
    } elseif ("$($values.Ip)".Trim()) {
      if ("$($values.Ip)".Trim() -notmatch '^[A-Za-z0-9.\-]+$') { $errors.ip = "Informe só o IP ou o nome do aparelho." }
      if ("$($values.Port)".Trim() -and -not (Test-PortNumber $values.Port)) { $errors.port = "Porta entre 1 e 65535." }
      try { Join-DvrTemplate $values | Out-Null } catch { $errors.password = "$($_.Exception.Message)" }
    }
  }
  if ($step -eq "review") {
    if (-not (Test-PortNumber $values.listen_port)) { $errors.listen_port = "Porta entre 1 e 65535." }
  }
  return $errors
}

function Test-PortNumber([string]$text) {
  return ("$text".Trim() -match '^\d{1,5}$') -and ([int]"$text".Trim() -ge 1) -and ([int]"$text".Trim() -le 65535)
}

# ───────────────────────────── aparência ─────────────────────────────
# Cores do painel local (public/index.html). Fonte padrão do Windows (Segoe UI), nunca abaixo de 9 pt.
# O layout é escrito em pixels de 100% e ampliado conforme a escala do Windows.
$script:Colors = @{
  Brand = "#103a9e"; BrandDark = "#0c2c78"; Accent = "#f2c111"; Text = "#1b2333"; Muted = "#5d6675"
  White = "#ffffff"; Soft = "#f5f7fb"; Border = "#d6dbe4"; Danger = "#c0291f"; SidebarMuted = "#b8c6ee"
  Info = "#eaf0fc"; Success = "#e6f5ec"; Failure = "#fdecea"; SuccessText = "#17703d"
}
$script:StepNames = @("Antes de começar", "Conta da arena", "Câmeras (DVR)", "Revisar e instalar")

function Get-Color([string]$name) { return [System.Drawing.ColorTranslator]::FromHtml($script:Colors[$name]) }

function New-Font([single]$size, [switch]$Semibold) {
  return New-Object System.Drawing.Font $(if ($Semibold) { "Segoe UI Semibold" } else { "Segoe UI" }), $size
}

# Ícone do Repeteco, com o mesmo desenho do favicon do painel.
function New-AppIcon {
  $bitmap = New-Object System.Drawing.Bitmap 64, 64
  $g = [System.Drawing.Graphics]::FromImage($bitmap)
  $g.SmoothingMode = "AntiAlias"
  $g.ScaleTransform((64 / 380), (64 / 380))
  $background = New-Object System.Drawing.Drawing2D.GraphicsPath
  foreach ($corner in @(@(0, 0, 180), @(172, 0, 270), @(172, 172, 0), @(0, 172, 90))) {
    $background.AddArc($corner[0], $corner[1], 208, 208, $corner[2], 90)
  }
  $background.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush (Get-Color "Brand")), $background)
  $g.TranslateTransform(190, 181.3)
  $g.ScaleTransform(1.45, 1.45)
  $pen = New-Object System.Drawing.Pen (Get-Color "Accent"), 26
  $g.DrawLine($pen, -87.5, 0, 87.5, 0)
  $g.DrawArc($pen, -87.5, -87.5, 175, 175, 0, -298)
  $arrow = [System.Drawing.PointF[]]@(
    (New-Object System.Drawing.PointF 55.23, 112.54), (New-Object System.Drawing.PointF 83.58, 54.66), (New-Object System.Drawing.PointF 19.74, 45.79))
  $g.FillPolygon((New-Object System.Drawing.SolidBrush (Get-Color "Accent")), $arrow)
  $g.Dispose()
  return [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
}

function Set-Position($control, [int]$x, [int]$y) { $control.Location = New-Object System.Drawing.Point $x, $y }
function Set-Size($control, [int]$width, [int]$height) { $control.Size = New-Object System.Drawing.Size $width, $height }

function New-Label([string]$text, $font, [string]$color = "Text") {
  $label = New-Object System.Windows.Forms.Label
  $label.Text = $text
  $label.Font = $font
  $label.ForeColor = Get-Color $color
  $label.AutoSize = $true
  $label.UseMnemonic = $false
  return $label
}

# Os controles são empilhados de cima para baixo; .Tag guarda a próxima posição livre.
function New-Page($parent, [int]$top = 32) {
  $page = New-Object System.Windows.Forms.Panel
  $page.Tag = $top
  if ($parent) { $parent.Controls.Add($page) }
  return $page
}

function Add-Text($page, [string]$text, [string]$kind = "body", [int]$x = 40, [int]$width = 580) {
  $styles = @{
    title   = @{ Font = (New-Font 18 -Semibold); Color = "Text"; Gap = 4 }
    lead    = @{ Font = (New-Font 10.5); Color = "Muted"; Gap = 28 }
    section = @{ Font = (New-Font 10.5 -Semibold); Color = "Text"; Gap = 2 }
    body    = @{ Font = (New-Font 10); Color = "Muted"; Gap = 20 }
  }
  $style = $styles[$kind]
  $label = New-Label $text $style.Font $style.Color
  # A altura é medida na escala real e convertida de volta para pixels de 100%.
  $scale = $(if ($script:Scale) { $script:Scale } else { 1 })
  $label.MaximumSize = New-Object System.Drawing.Size ([int]($width * $scale)), 0
  Set-Position $label ($x - 3) ([int]$page.Tag)
  $page.Controls.Add($label)
  $page.Tag = [int]$page.Tag + [int]($label.PreferredHeight / $scale) + $style.Gap
  $label.MaximumSize = New-Object System.Drawing.Size $width, 0
  return $label
}

# Rótulo, campo e texto de ajuda. Devolve o texto de ajuda, que também mostra o erro do campo.
# -KeepRow: não avança, para pôr outro campo ao lado.
function Add-Field($page, [string]$label, $control, [string]$hint = "", [int]$x = 40, [int]$width = 580, [switch]$KeepRow) {
  $top = [int]$page.Tag
  $title = New-Label $label (New-Font 10 -Semibold)
  Set-Position $title ($x - 3) $top
  $control.Font = New-Font 10.5
  $control.Width = $width
  Set-Position $control $x ($top + 25)
  $help = New-Label $hint (New-Font 9) "Muted"
  $help.MaximumSize = New-Object System.Drawing.Size (623 - $x), 0
  $help.Tag = $hint
  Set-Position $help ($x - 3) ($top + 57)
  $page.Controls.AddRange(@($title, $control, $help))
  if (-not $KeepRow) { $page.Tag = $top + 88 }
  return $help
}

function New-TextBox([string]$value, [switch]$Secret) {
  $box = New-Object System.Windows.Forms.TextBox
  $box.Text = $value
  $box.UseSystemPasswordChar = [bool]$Secret
  $box.BorderStyle = "FixedSingle"
  return $box
}

function New-CheckBox([string]$text) {
  $box = New-Object System.Windows.Forms.CheckBox
  $box.Text = $text
  $box.Font = New-Font 10
  $box.ForeColor = Get-Color "Muted"
  $box.AutoSize = $true
  return $box
}

function New-Button([string]$text, [switch]$Primary, [int]$width = 140) {
  $button = New-Object System.Windows.Forms.Button
  $button.Text = $text
  Set-Size $button $width 36
  $button.FlatStyle = "Flat"
  $button.Font = New-Font 10 -Semibold
  $button.Cursor = [System.Windows.Forms.Cursors]::Hand
  $button.BackColor = Get-Color $(if ($Primary) { "Brand" } else { "White" })
  $button.ForeColor = Get-Color $(if ($Primary) { "White" } else { "Brand" })
  $button.FlatAppearance.BorderColor = Get-Color $(if ($Primary) { "Brand" } else { "Border" })
  $button.FlatAppearance.MouseOverBackColor = Get-Color $(if ($Primary) { "BrandDark" } else { "Info" })
  return $button
}

# Moldura comum ao assistente e à tela de instalação: barra lateral, conteúdo e rodapé.
function New-AppWindow {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = "Repeteco · configuração do agente"
  $form.StartPosition = "CenterScreen"
  $form.FormBorderStyle = "FixedSingle"
  $form.MaximizeBox = $false
  $form.AutoScaleMode = "None"
  $form.Font = New-Font 10
  $form.BackColor = Get-Color "White"
  $form.Icon = New-AppIcon
  Set-Size $form 880 620
  $form.ClientSize = New-Object System.Drawing.Size 880, 620

  $content = New-Object System.Windows.Forms.Panel
  $content.Dock = "Fill"
  $footer = New-Object System.Windows.Forms.Panel
  $footer.Dock = "Bottom"
  $footer.Height = 72
  $footer.BackColor = Get-Color "Soft"
  $sidebar = New-Object System.Windows.Forms.Panel
  $sidebar.Dock = "Left"
  $sidebar.Width = 220
  $sidebar.BackColor = Get-Color "Brand"
  # A ordem importa: o Windows encaixa primeiro o que foi adicionado por último.
  $form.Controls.AddRange(@($content, $footer, $sidebar))

  $logoFile = Join-Path (Split-Path -Parent $PSScriptRoot) "assets\marca-dagua\marca-dagua.png"
  if (Test-Path -LiteralPath $logoFile) {
    $logo = New-Object System.Windows.Forms.PictureBox
    $logo.SizeMode = "Zoom"
    $logo.Image = [System.Drawing.Image]::FromFile($logoFile)
    Set-Size $logo 170 42
    Set-Position $logo 24 32
    $sidebar.Controls.Add($logo)
  }
  $stepLabels = @()
  for ($i = 0; $i -lt $script:StepNames.Count; $i++) {
    $item = New-Object System.Windows.Forms.Label
    $item.Text = "$($i + 1)    $($script:StepNames[$i])"
    $item.Padding = New-Object System.Windows.Forms.Padding 24, 0, 0, 0
    $item.TextAlign = "MiddleLeft"
    Set-Size $item 220 44
    Set-Position $item 0 (112 + 48 * $i)
    $sidebar.Controls.Add($item)
    $stepLabels += $item
  }
  return @{ Form = $form; Content = $content; Footer = $footer; Steps = $stepLabels }
}

function Set-ActiveStep($stepLabels, [int]$index) {
  for ($i = 0; $i -lt $stepLabels.Count; $i++) {
    $active = $i -eq $index
    $stepLabels[$i].ForeColor = Get-Color $(if ($active) { "Accent" } elseif ($i -lt $index) { "White" } else { "SidebarMuted" })
    $stepLabels[$i].BackColor = Get-Color $(if ($active) { "BrandDark" } else { "Brand" })
    $stepLabels[$i].Font = $(if ($active) { New-Font 10.5 -Semibold } else { New-Font 10.5 })
  }
}

# Amplia o layout conforme a escala, sem passar da altura da tela.
function Resize-ToScale($form) {
  if (-not $script:Scale -or $script:Scale -eq 1) { return }
  $form.Scale((New-Object System.Drawing.SizeF $script:Scale, $script:Scale))
  $available = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea.Height - 60
  if ($form.ClientSize.Height -gt $available) { $form.ClientSize = New-Object System.Drawing.Size $form.ClientSize.Width, $available }
}

# Cartão de resultado: faixa colorida, título, itens alinhados em colunas e uma observação.
# $items: lista de @{ Name; Value }. Sem título, esconde o cartão.
function Show-Result($banner, [string]$kind, [string]$title, $items = @(), [string]$note = "") {
  foreach ($old in @($banner.Controls)) { $banner.Controls.Remove($old); $old.Dispose() }
  $banner.Visible = [bool]$title
  if (-not $title) { return }
  $color = @{ Info = "Brand"; Success = "SuccessText"; Failure = "Danger" }[$kind]
  $banner.BackColor = Get-Color $kind

  $card = New-Object System.Windows.Forms.Panel
  $heading = New-Label $title (New-Font 10.5 -Semibold) $color
  Set-Position $heading 53 12
  $card.Controls.Add($heading)
  $y = 40
  # Duas colunas, para a lista não crescer para baixo.
  $column = 0
  foreach ($item in @($items)) {
    $x = 53 + 300 * $column
    $name = New-Label $item.Name (New-Font 9.5) "Muted"
    $value = New-Label $item.Value (New-Font 9.5 -Semibold)
    foreach ($label in @($name, $value)) { $label.AutoSize = $false; $label.AutoEllipsis = $true }
    Set-Size $name 130 20
    Set-Size $value 160 20
    Set-Position $name $x $y
    Set-Position $value ($x + 134) $y
    $card.Controls.AddRange(@($name, $value))
    $column = 1 - $column
    if ($column -eq 0) { $y += 24 }
  }
  if ($column) { $y += 24 }
  if ($note) {
    $text = New-Label $note (New-Font 9.5) "Muted"
    $text.MaximumSize = New-Object System.Drawing.Size 570, 0
    Set-Position $text 53 $y
    $card.Controls.Add($text)
    $y += [int]($text.GetPreferredSize((New-Object System.Drawing.Size 570, 0)).Height) + 4
  }
  $stripe = New-Object System.Windows.Forms.Panel
  $stripe.BackColor = Get-Color $color
  Set-Position $stripe 40 14
  Set-Size $stripe 4 ([math]::Max(20, $y - 20))
  $card.Controls.Add($stripe)

  $scale = $(if ($script:Scale) { $script:Scale } else { 1 })
  $card.Dock = "Fill"
  $card.AutoScroll = $true
  if ($scale -ne 1) { $card.Scale((New-Object System.Drawing.SizeF $scale, $scale)) }
  # Altura do conteúdo, até um limite; passando dele, o cartão rola.
  $banner.Height = [int]([math]::Min($y + 10, 124) * $scale)
  $banner.Controls.Add($card)
}

# ───────────────────────────── assistente ─────────────────────────────
# Em modo restrito a janela falharia pela metade, sem erro fatal: recusa antes, para o instalador
# seguir com o config.json.
function Assert-FullLanguage([string]$mode) {
  if ($mode -ne "FullLanguage") { throw "PowerShell em modo restrito ($mode)" }
}

# Sem isto, com a escala do Windows acima de 100%, o sistema amplia a janela como imagem e ela
# fica embaçada. A chamada é montada em memória (sem compilador nem DLL em disco) e precisa vir
# antes da primeira janela. Devolve a escala (1.0 = 100%).
function Enable-SharpRendering {
  try {
    $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
      (New-Object System.Reflection.AssemblyName "RepetecoDpi"), [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
    $type = $assembly.DefineDynamicModule("RepetecoDpi").DefineType("RepetecoDpi", "Public,Class")
    $method = $type.DefinePInvokeMethod("SetProcessDPIAware", "user32.dll", "Public,Static,PinvokeImpl",
      [System.Reflection.CallingConventions]::Standard, [bool], [type[]]@(),
      [System.Runtime.InteropServices.CallingConvention]::Winapi, [System.Runtime.InteropServices.CharSet]::Auto)
    $method.SetImplementationFlags("PreserveSig")
    [void]$type.CreateType()::SetProcessDPIAware()
    $graphics = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
    try { return $graphics.DpiX / 96 } finally { $graphics.Dispose() }
  } catch { return 1 }
}

# Abre o assistente preenchido com $CurrentFile. Ao instalar, grava $OutFile (já validado pelo
# agente) e devolve $true; se a pessoa cancelar, devolve $false. Lança erro se a janela não puder
# ser criada.
function Show-ConfigForm([string]$Node, [string]$SetupJs, [string]$Ffmpeg, [string]$CurrentFile, [string]$OutFile) {
  Assert-FullLanguage "$($ExecutionContext.SessionState.LanguageMode)"
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing -ErrorAction Stop
  $script:Scale = Enable-SharpRendering
  [System.Windows.Forms.Application]::EnableVisualStyles()

  $current = Read-ConfigFile $CurrentFile
  $defaults = (Invoke-Setup $Node $SetupJs "defaults" @{}).data
  $valueOf = { param($name) if ($current -and $null -ne $current.$name) { "$($current.$name)" } else { "$($defaults.$name)" } }

  $window = New-AppWindow
  $form = $window.Form
  $footer = $window.Footer
  $form.TopMost = $true

  # Cartão de resultado dos testes, acima do rodapé (conteúdo em Show-Result).
  $banner = New-Object System.Windows.Forms.Panel
  $banner.Dock = "Bottom"
  $banner.Visible = $false
  $form.Controls.Add($banner)
  $form.Controls.SetChildIndex($banner, 1)

  $pages = @()
  foreach ($name in $script:StepNames) {
    $page = New-Page $window.Content
    $page.Dock = "Fill"
    $page.AutoScroll = $true
    $page.Visible = $false
    $pages += $page
  }
  $ids = @("start", "server", "dvr", "review")
  $help = @{}

  # Etapa 1: instruções
  $page = $pages[0]
  [void](Add-Text $page $(if ($current) { "Reconfigurar o agente" } else { "Vamos configurar o agente" }) "title")
  [void](Add-Text $page "Leva poucos minutos. Antes de continuar, tenha em mãos:" "lead")
  # Listas dentro de @() são achatadas pelo PowerShell: por isso, tabelas.
  $checklist = @(
    @{ Title = "Dados da arena"; Text = "Endereço da API, token e código, fornecidos pelo administrador do Repeteco. O token aparece uma única vez, e gerar outro desativa o anterior." }
    @{ Title = "Acesso ao DVR"; Text = "Usuário e senha, de preferência só de visualização. O DVR precisa estar ligado, com RTSP ativado, na mesma rede deste PC." }
    @{ Title = "Rede"; Text = "Use cabo de rede e reserve no roteador um IP fixo para o DVR e para este PC." }
    @{ Title = "Energia"; Text = "Na BIOS, ative a opção de ligar sozinho quando a energia voltar (Restore on AC Power Loss)." }
  )
  foreach ($entry in $checklist) {
    [void](Add-Text $page $entry.Title "section")
    [void](Add-Text $page $entry.Text "body")
  }

  # Etapa 2: conta
  $page = $pages[1]
  [void](Add-Text $page "Conta da arena" "title")
  [void](Add-Text $page "Ligue este PC ao cadastro da arena no Repeteco." "lead")
  $apiUrl = New-TextBox $(if ($current) { $current.api_url } else { "" })
  $token = New-TextBox $(if ($current) { $current.agent_token } else { "" }) -Secret
  $arena = New-TextBox $(if ($current) { $current.codigo_arena } else { "" })
  $arena.CharacterCasing = "Upper"
  $help.api_url = Add-Field $page "Endereço da API" $apiUrl "Exemplo: https://api.suaempresa.com.br"
  $help.agent_token = Add-Field $page "Token do agente" $token "Cole o token como recebido."
  $help.codigo_arena = Add-Field $page "Código da arena" $arena "Formato ARENA-XXXX" -width 240
  $testApi = New-Button "Testar conexão" -width 160
  Set-Position $testApi 40 ([int]$page.Tag)
  $revealToken = New-CheckBox "Mostrar token"
  Set-Position $revealToken 220 ([int]$page.Tag + 7)
  $page.Controls.AddRange(@($testApi, $revealToken))

  # Etapa 3: DVR
  $dvr = Split-DvrTemplate $(if ($current) { $current.dvr_rtsp_template } else { "" })
  $page = $pages[2]
  [void](Add-Text $page "Câmeras (DVR)" "title")
  [void](Add-Text $page "Se a arena não usa DVR, deixe o IP em branco e continue." "lead")
  $model = New-Object System.Windows.Forms.ComboBox
  $model.DropDownStyle = "DropDownList"
  foreach ($name in $script:DvrModels.Keys) { [void]$model.Items.Add($name) }
  $model.SelectedItem = $dvr.Model
  [void](Add-Field $page "Marca do DVR" $model "" -width 280)
  # Sem texto de ajuda, a linha é mais baixa: sobra espaço para o cartão de resultado.
  $groupTop = [int]$page.Tag - 18

  $known = New-Page $page 0
  Set-Position $known 0 $groupTop
  Set-Size $known 640 150
  $ip = New-Object System.Windows.Forms.ComboBox
  $ip.Text = $dvr.Ip
  $search = New-Button "Buscar DVR" -width 132
  Set-Position $search 488 23
  $known.Controls.Add($search)
  $rtspPort = New-TextBox $dvr.Port
  $help.port = Add-Field $known "Porta RTSP" $rtspPort "" -x 368 -width 100 -KeepRow
  $help.ip = Add-Field $known "IP do DVR" $ip "Use a busca ou veja o IP no menu de rede do DVR." -width 312
  $user = New-TextBox $dvr.User
  $password = New-TextBox $dvr.Password -Secret
  [void](Add-Field $known "Senha" $password "" -x 340 -width 280 -KeepRow)
  # O erro da senha é longo: a ajuda fica sob o usuário, com a largura toda.
  $help.password = Add-Field $known "Usuário" $user "" -width 280

  $custom = New-Page $page 0
  Set-Position $custom 0 $groupTop
  Set-Size $custom 640 88
  $template = New-TextBox $dvr.Template -Secret
  $help.template = Add-Field $custom "Endereço RTSP completo" $template "Use {canal} no lugar do número do canal."

  # Linha de teste: acompanha a altura do grupo visível.
  $testRow = New-Page $page 0
  Set-Size $testRow 640 72
  $channel = New-TextBox "1"
  [void](Add-Field $testRow "Canal do teste" $channel "" -width 100 -KeepRow)
  $testDvr = New-Button "Testar imagem" -width 150
  Set-Position $testDvr 160 23
  $revealDvr = New-CheckBox "Mostrar senha"
  Set-Position $revealDvr 330 30
  $testRow.Controls.AddRange(@($testDvr, $revealDvr))

  $toggleModel = {
    $other = "$($model.SelectedItem)" -eq "Outro"
    $custom.Visible = $other
    $known.Visible = -not $other
    Set-Position $testRow 0 ($(if ($other) { $custom.Bottom } else { $known.Bottom }))
  }
  $model.Add_SelectedIndexChanged($toggleModel)
  & $toggleModel
  $revealToken.Add_CheckedChanged({ $token.UseSystemPasswordChar = -not $revealToken.Checked })
  $revealDvr.Add_CheckedChanged({
      foreach ($box in @($password, $template)) { $box.UseSystemPasswordChar = -not $revealDvr.Checked }
    })

  # Etapa 4: revisão
  $page = $pages[3]
  [void](Add-Text $page "Revisar e instalar" "title")
  [void](Add-Text $page "Confira os dados. Para corrigir, use Voltar." "lead")
  $summary = @{}
  foreach ($row in @(@{ Key = "api"; Name = "API" }, @{ Key = "arena"; Name = "Arena" }, @{ Key = "dvr"; Name = "DVR" })) {
    $name = New-Label $row.Name (New-Font 10) "Muted"
    Set-Position $name 37 ([int]$page.Tag)
    $value = New-Label "" (New-Font 10 -Semibold)
    $value.AutoSize = $false
    $value.AutoEllipsis = $true
    Set-Size $value 500 24
    Set-Position $value 117 ([int]$page.Tag)
    $page.Controls.AddRange(@($name, $value))
    $summary[$row.Key] = $value
    $page.Tag = [int]$page.Tag + 30
  }
  $page.Tag = [int]$page.Tag + 16
  $listenPort = New-TextBox (& $valueOf "listen_port")
  $help.listen_port = Add-Field $page "Porta do painel e dos botões" $listenPort "O agente liga junto com o PC; o painel abre em http://localhost nesta porta." -width 120
  $advanced = New-CheckBox "Mostrar opções avançadas"
  Set-Position $advanced 40 ([int]$page.Tag)
  $page.Controls.Add($advanced)

  $advancedPanel = New-Page $page 0
  Set-Position $advancedPanel 0 ([int]$page.Tag + 40)
  Set-Size $advancedPanel 640 176
  $numbers = [ordered]@{
    clip_seconds                 = "Replay (s)"
    segment_seconds              = "Pedaço (s)"
    buffer_seconds               = "Buffer (s)"
    latency_compensation_seconds = "Compensar atraso (s)"
    debounce_seconds             = "Entre cliques (s)"
    stall_seconds                = "Câmera parada (s)"
  }
  $numberBoxes = @{}
  $column = 0
  foreach ($name in $numbers.Keys) {
    $numberBoxes[$name] = New-TextBox (& $valueOf $name)
    [void](Add-Field $advancedPanel $numbers[$name] $numberBoxes[$name] "" -x (40 + 200 * $column) -width 140 -KeepRow:($column -lt 2))
    $column = ($column + 1) % 3
  }
  $keepClips = New-CheckBox "Manter cópia dos clipes"
  $keepClips.Checked = [bool]($current -and $current.keep_local_clips -eq $true)
  Set-Position $keepClips 340 ([int]$advanced.Top)
  $page.Controls.Add($keepClips)
  $advancedPanel.Visible = $false
  $keepClips.Visible = $false
  $advanced.Add_CheckedChanged({
      $advancedPanel.Visible = $advanced.Checked
      $keepClips.Visible = $advanced.Checked
    })

  # Rodapé: cancelar à esquerda, navegação à direita
  $back = New-Button "Voltar" -width 110
  $next = New-Button "Continuar" -Primary -width 180
  $cancel = New-Button "Cancelar" -width 110
  Set-Position $cancel 40 18
  Set-Position $back 318 18
  Set-Position $next 440 18
  $footer.Controls.AddRange(@($cancel, $back, $next))
  $cancel.DialogResult = "Cancel"
  $form.CancelButton = $cancel
  $form.AcceptButton = $next

  $state = @{ Index = 0 }
  $setStatus = {
    param([string]$kind, [string]$title, $items = @(), [string]$note = "")
    Show-Result $banner $kind $title $items $note
  }
  $dvrValues = {
    @{ Model = "$($model.SelectedItem)"; Ip = $ip.Text; Port = $rtspPort.Text; User = $user.Text; Password = $password.Text; Template = $template.Text }
  }
  $stepValues = {
    param($id)
    if ($id -eq "server") { return @{ api_url = $apiUrl.Text; agent_token = $token.Text; codigo_arena = $arena.Text } }
    if ($id -eq "dvr") { return & $dvrValues }
    return @{ listen_port = $listenPort.Text }
  }
  # Mostra os erros junto dos campos; devolve $true se a etapa está certa.
  $check = {
    param($id)
    foreach ($label in $help.Values) { $label.Text = $label.Tag; $label.ForeColor = Get-Color "Muted" }
    & $setStatus "Info" ""
    $errors = Get-StepErrors $id (& $stepValues $id)
    foreach ($key in $errors.Keys) { $help[$key].Text = $errors[$key]; $help[$key].ForeColor = Get-Color "Danger" }
    return $errors.Count -eq 0
  }
  $showStep = {
    $id = $ids[$state.Index]
    for ($i = 0; $i -lt $pages.Count; $i++) { $pages[$i].Visible = $i -eq $state.Index }
    Set-ActiveStep $window.Steps $state.Index
    $back.Visible = $state.Index -gt 0
    $next.Text = $(if ($id -ne "review") { "Continuar" } elseif ($current) { "Salvar e atualizar" } else { "Instalar agente" })
    & $setStatus "Info" ""
    if ($id -eq "start" -or $id -eq "review") { $next.Select() }
    if ($id -eq "review") {
      $camera = "sem DVR"
      try {
        $url = Join-DvrTemplate (& $dvrValues)
        if ($url -and "$($model.SelectedItem)" -eq "Outro") { $camera = "endereço informado à mão" }
        elseif ($url) { $camera = "$($model.SelectedItem) em $($ip.Text.Trim()):$($rtspPort.Text.Trim())" }
      } catch { $camera = "verifique a etapa Câmeras" }
      $summary.api.Text = $apiUrl.Text.Trim()
      $summary.arena.Text = $arena.Text.Trim()
      $summary.dvr.Text = $camera
    }
  }

  # Roda um comando do setup.js com os botões travados.
  $buttons = @($testApi, $search, $testDvr, $back, $next)
  $run = {
    param($command, $data, $message)
    & $setStatus "Info" $message
    foreach ($button in $buttons) { $button.Enabled = $false }
    try {
      return Invoke-Setup $Node $SetupJs $command $data { [System.Windows.Forms.Application]::DoEvents() }
    } finally {
      foreach ($button in $buttons) { $button.Enabled = $true }
    }
  }

  $testApi.Add_Click({
      if (-not (& $check "server")) { return }
      $result = & $run "test-api" (& $stepValues "server") "Consultando a API..."
      if (-not $result.ok) {
        & $setStatus "Failure" "Não foi possível conectar" @() "Confira o endereço, o token, o código e a internet deste PC.`r`nDetalhe: $($result.error)"
        return
      }
      $courts = @($result.data.courts | ForEach-Object {
          $source = "$($_.source)"
          @{ Name = $_.name; Value = $(if (-not $source) { "sem câmera ativa" } elseif ($source -match '^\d+$') { "canal $source" } else { $source }) }
        })
      $first = @($result.data.courts | Where-Object { "$($_.source)" -match '^\d+$' })
      if ($first.Count) { $channel.Text = "$($first[0].source)" }
      & $setStatus "Success" "Conexão ok · $($result.data.arena)" $courts
    })

  $search.Add_Click({
      $result = & $run "discover" @{ rtsp_port = $rtspPort.Text } "Procurando aparelhos na rede local..."
      if (-not $result.ok) { & $setStatus "Failure" "A busca falhou" @() $result.error; return }
      $devices = @($result.data)
      $ip.Items.Clear()
      foreach ($device in $devices) { [void]$ip.Items.Add($device.ip) }
      if (-not $devices.Count) {
        & $setStatus "Failure" "Nenhum aparelho encontrado" @() "Confira se o DVR está ligado na mesma rede ou informe o IP à mão."
        return
      }
      $found = @($devices | ForEach-Object {
          $how = @()
          if ($_.onvif) { $how += "ONVIF" }
          if ($_.rtsp) { $how += "RTSP" }
          @{ Name = $_.ip; Value = $how -join " e " }
        })
      & $setStatus "Success" "Aparelhos encontrados · escolha o DVR na lista de IP" $found
      if (-not $ip.Text) { $ip.DroppedDown = $true }
    })

  $testDvr.Add_Click({
      if (-not (& $check "dvr")) { return }
      $url = Join-DvrTemplate (& $dvrValues)
      $result = & $run "test-dvr" @{ template = $url; channel = $channel.Text; ffmpeg = $Ffmpeg } "Abrindo o canal $($channel.Text)..."
      if ($result.ok) { & $setStatus "Success" "Imagem recebida" @() $result.data.address }
      else { & $setStatus "Failure" "Sem imagem" @() "Confira usuário, senha, canal e se o RTSP está ativado.`r`nDetalhe: $($result.error)" }
    })

  $back.Add_Click({ $state.Index--; & $showStep })
  $next.Add_Click({
      $id = $ids[$state.Index]
      if ($id -ne "start" -and -not (& $check $id)) { return }
      if ($id -ne "review") { $state.Index++; & $showStep; return }
      # As etapas anteriores são conferidas de novo (a configuração atual pode estar incompleta).
      foreach ($previous in @("server", "dvr")) {
        if ((Get-StepErrors $previous (& $stepValues $previous)).Count) {
          $state.Index = $(if ($previous -eq "server") { 1 } else { 2 })
          & $showStep
          [void](& $check $previous)
          return
        }
      }
      $values = @{
        api_url           = $apiUrl.Text.Trim()
        agent_token       = $token.Text.Trim()
        codigo_arena      = $arena.Text.Trim().ToUpper()
        dvr_rtsp_template = Join-DvrTemplate (& $dvrValues)
        listen_port       = ConvertTo-ConfigNumber $listenPort.Text
        keep_local_clips  = [bool]$keepClips.Checked
      }
      foreach ($name in $numberBoxes.Keys) { $values[$name] = ConvertTo-ConfigNumber $numberBoxes[$name].Text }
      Write-ConfigFile (Merge-ConfigValues (Read-ConfigFile $CurrentFile) $values) $OutFile
      $result = & $run "validate" @{ file = $OutFile } "Validando..."
      if (-not $result.ok) {
        Remove-Item -Force -LiteralPath $OutFile -ErrorAction SilentlyContinue
        & $setStatus "Failure" "Configuração inválida" @() $result.error
        return
      }
      $form.DialogResult = "OK"
    })

  # Reconfiguração pula as instruções.
  if ($current) { $state.Index = 1 }
  Resize-ToScale $form
  $form.Add_Shown({ & $showStep })

  try { return $form.ShowDialog() -eq "OK" } finally { $form.Dispose() }
}

# ───────────────────────────── instalação ─────────────────────────────
# A tela de progresso roda em outra linha de execução, para não congelar enquanto o instalador
# trabalha. Os dois lados conversam por uma tabela sincronizada.
function Start-ProgressWindow {
  $state = [hashtable]::Synchronized(@{ Percent = 0; Text = "Preparando..."; Status = "running"; Message = ""; Url = ""; Warnings = "" })
  $runspace = [runspacefactory]::CreateRunspace()
  $runspace.ApartmentState = "STA"
  $runspace.Open()
  $shell = [powershell]::Create()
  $shell.Runspace = $runspace
  [void]$shell.AddScript({
      param($script, $state, $scale)
      . $script
      $script:Scale = $scale
      Show-ProgressForm $state
    }).AddArgument((Join-Path $PSScriptRoot "configure.ps1")).AddArgument($state).AddArgument($script:Scale)
  return @{ State = $state; Shell = $shell; Handle = $shell.BeginInvoke() }
}

# Mostra o resultado ("ok", "warning" ou "failed") e espera a pessoa fechar a janela.
function Complete-ProgressWindow($window, [string]$status, [string]$message, [string]$url = "") {
  $window.State.Message = $message
  $window.State.Url = $url
  $window.State.Status = $status
  while (-not $window.Handle.IsCompleted) { Start-Sleep -Milliseconds 200 }
  $window.Shell.Runspace.Dispose()
  $window.Shell.Dispose()
}

function Show-ProgressForm($state) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()
  $window = New-AppWindow
  $form = $window.Form
  Set-ActiveStep $window.Steps 3

  $page = New-Page $window.Content 120
  $page.Dock = "Fill"
  $title = New-Label "Instalando o agente" (New-Font 18 -Semibold)
  Set-Position $title 37 120
  $text = New-Label $state.Text (New-Font 10.5) "Muted"
  $text.MaximumSize = New-Object System.Drawing.Size 580, 0
  Set-Position $text 37 164
  $bar = New-Object System.Windows.Forms.ProgressBar
  Set-Position $bar 40 240
  Set-Size $bar 580 14
  $bar.Style = "Continuous"
  $percent = New-Label "0%" (New-Font 10 -Semibold) "Brand"
  Set-Position $percent 37 262
  $warningsTitle = New-Label "Avisos" (New-Font 10.5 -Semibold)
  Set-Position $warningsTitle 37 310
  $warningsTitle.Visible = $false
  $details = New-Label "" (New-Font 10) "Muted"
  $details.MaximumSize = New-Object System.Drawing.Size 580, 0
  Set-Position $details 37 336
  $page.AutoScroll = $true
  $page.Controls.AddRange(@($title, $text, $bar, $percent, $warningsTitle, $details))

  $close = New-Button "Fechar" -width 110
  Set-Position $close 318 18
  $open = New-Button "Abrir painel" -Primary -width 180
  Set-Position $open 440 18
  $close.Visible = $false
  $open.Visible = $false
  $window.Footer.Controls.AddRange(@($close, $open))
  $close.Add_Click({ $form.Close() })
  # Pelo Explorer, o navegador abre sem a elevação do instalador.
  $open.Add_Click({ Start-Process explorer.exe $state.Url; $form.Close() })

  # Fechar no meio não interrompe a instalação: a janela fica até o fim.
  $form.Add_FormClosing({ param($source, $event) if ($state.Status -eq "running") { $event.Cancel = $true } })

  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 100
  $timer.Add_Tick({
      $bar.Value = [math]::Max(0, [math]::Min(100, [int]$state.Percent))
      $percent.Text = "$($bar.Value)%"
      $text.Text = $state.Text
      $details.Text = $state.Warnings
      $warningsTitle.Visible = [bool]$state.Warnings
      if ($state.Status -eq "running") { return }
      $timer.Stop()
      $title.Text = @{ ok = "Tudo pronto"; warning = "Instalado, com avisos"; failed = "A instalação falhou" }[$state.Status]
      $title.ForeColor = Get-Color $(if ($state.Status -eq "failed") { "Danger" } else { "Text" })
      $text.Text = $state.Message
      if ($state.Status -ne "failed") { $bar.Value = 100; $percent.Text = "100%" }
      $close.Visible = $true
      $open.Visible = [bool]$state.Url
    })
  $timer.Start()

  Resize-ToScale $form
  $form.Add_Shown({ $form.Activate() })
  try { [void]$form.ShowDialog() } finally { $timer.Dispose(); $form.Dispose() }
}
