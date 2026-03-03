param([Parameter(Mandatory=$true)][string]$Name)
dotnet ef migrations add $Name --project Note.Data --startup-project Note.Migrations --context NoteDbContext --output-dir Migrations
