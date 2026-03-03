function Show-Menu {
    Clear-Host
    Write-Host "================================" -ForegroundColor Cyan
    Write-Host "   EF Core Migration Manager    " -ForegroundColor Cyan
    Write-Host "================================" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "  1. Add Migration" -ForegroundColor Yellow
    Write-Host "  2. Update Database"
    Write-Host "  3. Remove Last Migration"
    Write-Host "  4. List Migrations"
    Write-Host "  5. Generate SQL Script"
    Write-Host ""
    Write-Host "  Q. Quit" -ForegroundColor DarkGray
    Write-Host ""
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

do {
    Show-Menu
    $choice = Read-Host "Select an option"

    switch ($choice.ToUpper()) {
        "1" {
            Write-Host ""
            $name = Read-Host "Enter migration name"
            if ($name) {
                & "$scriptDir\Add-Migration.ps1" -Name $name
            } else {
                Write-Host "Migration name is required." -ForegroundColor Red
            }
            Write-Host ""
            Read-Host "Press Enter to continue"
        }
        "2" {
            Write-Host ""
            & "$scriptDir\Update-Database.ps1"
            Write-Host ""
            Read-Host "Press Enter to continue"
        }
        "3" {
            Write-Host ""
            $confirm = Read-Host "Are you sure you want to remove the last migration? (y/N)"
            if ($confirm -eq "y" -or $confirm -eq "Y") {
                & "$scriptDir\Remove-Migration.ps1"
            } else {
                Write-Host "Operation cancelled." -ForegroundColor Yellow
            }
            Write-Host ""
            Read-Host "Press Enter to continue"
        }
        "4" {
            Write-Host ""
            & "$scriptDir\List-Migrations.ps1"
            Write-Host ""
            Read-Host "Press Enter to continue"
        }
        "5" {
            Write-Host ""
            $from = Read-Host "From migration (leave empty for start)"
            $to = Read-Host "To migration (leave empty for latest)"
            & "$scriptDir\Generate-Script.ps1" -From $from -To $to
            Write-Host ""
            Read-Host "Press Enter to continue"
        }
        "Q" {
            Write-Host "Goodbye!" -ForegroundColor Green
        }
        default {
            Write-Host "Invalid option. Please try again." -ForegroundColor Red
            Start-Sleep -Seconds 1
        }
    }
} while ($choice.ToUpper() -ne "Q")
