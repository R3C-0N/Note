# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Test Commands

```bash
# Build the solution
dotnet build NoteApp.slnx

# Run the application
dotnet run --project Note.App/Note.App/Note.App.csproj

# Run all tests
dotnet test Note.Tests/Note.Tests.csproj

# Run a specific test
dotnet test Note.Tests/Note.Tests.csproj --filter "FullyQualifiedName~TestMethodName"
```

## Architecture

This is a WinUI 3 desktop note-taking application built with .NET 8 using a layered architecture:

```
Note.App (UI)  →  Note.Core (Business Logic)  →  Note.Data (Data Access)
     ↓                    ↓                            ↓
  WinUI 3 XAML      ViewModels + Services       EF Core + SQLite
```

### Projects

- **Note.App**: WinUI 3 presentation layer with Views, Controls, and Converters. DI configuration in `App.xaml.cs`.
- **Note.Core**: Business logic containing ViewModels (MVVM Toolkit), Services (PageService, WorkspaceService, MarkdownService), and the PageNode model.
- **Note.Data**: Data access with EF Core SQLite. Contains Page/Workspace entities, NoteDbContext, and Repository implementations.
- **Note.Tests**: xUnit tests using in-memory database.

### Key Patterns

- **MVVM**: Uses CommunityToolkit.Mvvm with `[ObservableProperty]` attributes and `RelayCommand`
- **Repository Pattern**: IPageRepository/IWorkspaceRepository abstract data access
- **Service Pattern**: IPageService/IWorkspaceService/IMarkdownService for business logic
- **Dependency Injection**: Configured in App.xaml.cs using Microsoft.Extensions.DependencyInjection

### Data Model

- **Workspace**: Container for pages with name and icon
- **Page**: Hierarchical content with Title, Content (markdown), ParentId (self-referential), WorkspaceId, SortOrder, IsFavorite
- **PageNode**: Observable UI model for tree view display

### Database

SQLite database stored at `%LOCALAPPDATA%\note.db`. Migrations run automatically on app launch via `NoteDbContext`.
