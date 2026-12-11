# Lanceur fixe des blocs de code de NoteApp (ne contient aucune donnee de
# l'utilisateur) : lit job.json a cote de ce fichier, puis lance
# l'interpreteur sur le snippet dans le dossier de la note. Toute etape
# preparatoire en echec arrete le script : le code ne s'execute jamais
# ailleurs que dans le dossier de la note.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
try {
    $job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'job.json') -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    $Host.UI.RawUI.WindowTitle = $job.title
    foreach ($p in $job.env.PSObject.Properties) { Set-Item -LiteralPath ('Env:' + $p.Name) -Value $p.Value -ErrorAction Stop }
    Set-Location -LiteralPath $job.cwd -ErrorAction Stop
} catch {
    Write-Host ('NoteApp : preparation impossible, code non execute ({0})' -f $_.Exception.Message)
    exit 1
}
$argv = @($job.args)
if ($job.wsl) {
    $converted = @(& $job.exe -e wslpath -a -u $argv[-1])
    if ($LASTEXITCODE -ne 0 -or $converted.Count -ne 1 -or -not $converted[0]) {
        Write-Host 'NoteApp : conversion du chemin pour WSL impossible, code non execute'
        exit 1
    }
    $argv[-1] = $converted[0]
}
& $job.exe @argv
$code = $LASTEXITCODE
Write-Host ''
Write-Host ('--- Termine (code {0}) ---' -f $code)
