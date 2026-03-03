param([string]$From = "", [string]$To = "")
$output = "MigrationManager/Scripts/migration_$(Get-Date -Format 'yyyyMMdd_HHmmss').sql"
$cmd = "dotnet ef migrations script --project Note.Data --startup-project Note.Migrations --context NoteDbContext --output $output"
if ($From) { $cmd += " --from $From" }
if ($To) { $cmd += " --to $To" }
Invoke-Expression $cmd
Write-Host "Script generated: $output"
