# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Test Commands

```bash
# Build the whole solution
dotnet build NoteApp.slnx

# Run the unpackaged app (fast iteration; no MSIX deployment)
dotnet run --project Note.App/Note.App/Note.App.csproj

# Unit tests (in-memory EF Core)
dotnet test Note.Tests/Note.Tests.csproj
dotnet test Note.Tests/Note.Tests.csproj --filter "FullyQualifiedName~TestMethodName"

# UI tests (FlaUI; requires the packaged app to be DEPLOYED first via the
# Note.App (Package).wapproj — Build > Deploy in Visual Studio).
dotnet test Note.UITests/Note.UITests.csproj
```

EF Core migrations are managed via `MigrationManager/Menu.ps1` (interactive) or the scripts under `MigrationManager/Scripts/`. They invoke `dotnet ef` with `--project Note.Data --startup-project Note.Migrations --context NoteDbContext`.

## Architecture

WinUI 3 desktop note-taking app on **.NET 10** (`net10.0` / `net10.0-windows10.0.19041.0`). Layered:

```
Note.App (UI host) ──┐
                     ├─► Note.Core (services, viewmodels)  ─► Note.Data (entities, repo interfaces)
Note.Views (controls)┘                                         ▲
                                                               │
            Note.FileSystem (filesystem-backed repos) ─────────┘
            Note.Migrations (EF Core migrations, design-time only)
```

### Projects

- **Note.App** — WinUI 3 entry point. `App.xaml.cs` wires up DI; `MainWindow` hosts `ShellPage`. Owns `LocalSettingsService` and `LocalWorkspacePathProvider` (both backed by `ApplicationData.Current.LocalSettings`, so they only work in the packaged app).
- **Note.App (Package)** — `.wapproj` that produces the MSIX. UI tests resolve this package's AUMID/PFN at runtime via `Get-AppxPackage`, so it must be deployed before running UI tests.
- **Note.Core** — Services (`PageService`, `WorkspaceService`, `MarkdownService`), ViewModels (CommunityToolkit.Mvvm with `[ObservableProperty]` / `RelayCommand`), and the `PageNode` observable tree model. Defines `IWorkspacePathProvider` so the DI graph stays UI-host-agnostic.
- **Note.Data** — Entity types (`Page`, `Workspace`), repository **interfaces** (`IPageRepository`, `IWorkspaceRepository`), and `NoteDbContext`. The EF-based `PageRepository` / `WorkspaceRepository` here are **legacy** — used only by `Note.Tests` (in-memory provider). The running app does not use them.
- **Note.FileSystem** — The **active** repository implementations: `FilePageRepository` and `FileWorkspaceRepository`. Stores pages as Markdown files with YAML-style frontmatter and uses an in-memory cache invalidated on `ActiveWorkspaceChanged`. `WorkspaceScanner` walks the workspace tree on demand; `FrontmatterParser` is a hand-rolled parser (not full YAML).
- **Note.Migrations** — Design-time-only project: `DesignTimeDbContextFactory` plus the EF migration files. Kept as scaffolding for the entity model; not loaded at runtime. The MigrationManager scripts target this project.
- **Note.Views** — Reusable WinUI controls. Most importantly `RichMarkdownBox`, a WebView2-hosted Markdown editor whose UI is `Assets/editor.html`. Toggles between rich and raw mode via dependency properties.
- **Note.Tests** — xUnit unit tests for `PageService`/`WorkspaceService` against the EF in-memory provider (uses the legacy `Note.Data` repos, not `Note.FileSystem`).
- **Note.UITests** — xUnit + FlaUI/UIA3 end-to-end tests. `AppFixture` is shared via `[Collection("UI")]` so the packaged app launches once per run; it kills any running instance, wipes packaged settings, and drives the first-run workspace dialog automatically.
- **MigrationManager/** — PowerShell wrappers around `dotnet ef`. Not part of the build.

### Storage model (important — not what the projects suggest at first glance)

A workspace is a **folder on disk** chosen by the user. Inside it:

- Plain pages are `.md` files. The on-disk filename is derived from the title via `FileNameHelper.TitleToFileName`; the canonical title is in YAML frontmatter (`id`, `icon`, `sortOrder`, `createdAt`, `updatedAt`, optional `isFolder: true`). `WorkspaceScanner` derives the displayed title from the file/directory name, not the frontmatter — so renaming a page renames the file.
- A "folder page" (`Page.IsFolder == true`) is a real subdirectory containing an `_index.md` (the folder's own content + frontmatter). Children sit alongside `_index.md`. Moving or renaming a folder page physically moves/renames the directory and rewrites all cached relative paths under that prefix.
- `.note/favorites.json` — list of favorite page IDs.
- `.note/index.json` — flat search index (id, relative path, title, content snippet) maintained on every Add/Update/Delete; consumed by `FilePageRepository.SearchAsync`.

The workspace **registry** (which folders are workspaces, and which is active) lives in packaged-app local settings under `WorkspaceRegistry` / `ActiveWorkspaceId` (`LocalWorkspacePathProvider`). Switching workspaces fires `ActiveWorkspaceChanged`, which invalidates `FilePageRepository`'s per-workspace cache.

`%LOCALAPPDATA%\note.db` and `NoteDbContext` are **not** the runtime store. The DbContext is retained to host the entity model for design-time migrations and to back the in-memory unit tests.

### DI wiring (Note.App/App.xaml.cs)

Repositories are bound to the **filesystem** implementations from `Note.FileSystem`:

```
IPageRepository      → FilePageRepository
IWorkspaceRepository → FileWorkspaceRepository
IWorkspacePathProvider → LocalWorkspacePathProvider   (singleton; reads/writes packaged LocalSettings)
ISettingsService     → LocalSettingsService
IMarkdownService     → MarkdownService                (Markdig)
IMarkdownFormattingService → MarkdownFormattingService (used by RichMarkdownBox)
```

ViewModels are transient except `SettingsViewModel`, which is singleton (theme is applied once at launch from `ISettingsService.Theme`).

### Key patterns

- **MVVM** via CommunityToolkit.Mvvm — prefer `[ObservableProperty]` partial fields and `[RelayCommand]` methods over manual `INotifyPropertyChanged` plumbing.
- **Repository pattern** — services depend on `IPageRepository`/`IWorkspaceRepository`. When adding a feature, extend both the interface (in `Note.Data`) and the live implementation (in `Note.FileSystem`); keep the legacy EF impl building because `Note.Tests` still depends on it.
- **Workspace-scoped repo cache** — `FilePageRepository` lazily scans each workspace and caches the result. Mutations must update both the cache (`PageById`, `IdToRelativePath`, `Favorites`) **and** the on-disk index/favorites files; otherwise search and the next reload will diverge.

### Adding a migration

`./MigrationManager/Menu.ps1` then choose "Add Migration". Equivalent to:

```
dotnet ef migrations add <Name> --project Note.Data --startup-project Note.Migrations --context NoteDbContext --output-dir Migrations
```

Migrations only matter if the EF model is reintroduced as a runtime store; today they exist to keep the schema documented alongside the entity types.
