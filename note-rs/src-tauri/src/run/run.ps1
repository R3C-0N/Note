# Lanceur fixe des blocs de code de NoteApp (ne contient aucune donnee de
# l'utilisateur) : lit job.json a cote de ce fichier, puis lance
# l'interpreteur sur le snippet dans le dossier de la note.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'job.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Host.UI.RawUI.WindowTitle = $job.title
foreach ($p in $job.env.PSObject.Properties) { Set-Item -LiteralPath ('Env:' + $p.Name) -Value $p.Value }
Set-Location -LiteralPath $job.cwd
$argv = @($job.args)
if ($job.wsl) { $argv[-1] = (& wsl.exe -e wslpath -a -u $argv[-1]) }
& $job.exe @argv
$code = $LASTEXITCODE
Write-Host ''
Write-Host ('--- Termine (code {0}) ---' -f $code)
