using Note.Core.Services;
using Note.Data.Models;
using Note.Data.Repositories;
using Note.FileSystem.Models;
using System.Text.Json;

namespace Note.FileSystem.Repositories;

public class FileWorkspaceRepository : IWorkspaceRepository
{
    private readonly IWorkspacePathProvider _pathProvider;
    private readonly JsonSerializerOptions _jsonOptions = new() { WriteIndented = true };

    public FileWorkspaceRepository(IWorkspacePathProvider pathProvider)
    {
        _pathProvider = pathProvider;
    }

    public async Task<Workspace?> GetByIdAsync(Guid id)
    {
        string? path = _pathProvider.GetWorkspaceFolderPath(id);
        if (path == null) return null;
        return await ReadWorkspaceJsonAsync(id, path);
    }

    public async Task<IEnumerable<Workspace>> GetAllAsync()
    {
        var list = new List<Workspace>();
        foreach (var (id, folderPath) in _pathProvider.GetAllWorkspacePaths())
        {
            var ws = await ReadWorkspaceJsonAsync(id, folderPath);
            if (ws != null) list.Add(ws);
        }
        return list;
    }

    public async Task<Workspace?> GetDefaultWorkspaceAsync()
    {
        var activeId = _pathProvider.GetActiveWorkspaceId();
        if (activeId == null) return null;
        string? path = _pathProvider.GetActiveWorkspaceFolderPath();
        if (path == null) return null;
        return await ReadWorkspaceJsonAsync(activeId.Value, path);
    }

    public async Task<Workspace> AddAsync(Workspace workspace)
    {
        string? path = _pathProvider.GetWorkspaceFolderPath(workspace.Id);
        if (path == null) throw new InvalidOperationException($"No path registered for workspace {workspace.Id}");

        string noteDir = Path.Combine(path, ".note");
        Directory.CreateDirectory(noteDir);

        if (workspace.CreatedAt == default) workspace.CreatedAt = DateTime.UtcNow;
        if (workspace.UpdatedAt == default) workspace.UpdatedAt = DateTime.UtcNow;

        var json = new WorkspaceJson
        {
            Id = workspace.Id,
            Name = workspace.Name,
            Icon = workspace.Icon,
            CreatedAt = workspace.CreatedAt,
            UpdatedAt = workspace.UpdatedAt
        };

        string wsPath = Path.Combine(noteDir, "workspace.json");
        await File.WriteAllTextAsync(wsPath, JsonSerializer.Serialize(json, _jsonOptions));

        string favPath = Path.Combine(noteDir, "favorites.json");
        if (!File.Exists(favPath)) await File.WriteAllTextAsync(favPath, "[]");
        string indexPath = Path.Combine(noteDir, "index.json");
        if (!File.Exists(indexPath)) await File.WriteAllTextAsync(indexPath, "[]");

        return workspace;
    }

    public async Task UpdateAsync(Workspace workspace)
    {
        string? path = _pathProvider.GetWorkspaceFolderPath(workspace.Id);
        if (path == null) return;

        workspace.UpdatedAt = DateTime.UtcNow;
        var json = new WorkspaceJson
        {
            Id = workspace.Id,
            Name = workspace.Name,
            Icon = workspace.Icon,
            CreatedAt = workspace.CreatedAt,
            UpdatedAt = workspace.UpdatedAt
        };

        string wsPath = Path.Combine(path, ".note", "workspace.json");
        await File.WriteAllTextAsync(wsPath, JsonSerializer.Serialize(json, _jsonOptions));
    }

    public Task DeleteAsync(Guid id)
    {
        // Only unregister — never delete files
        return _pathProvider.UnregisterWorkspaceAsync(id);
    }

    private async Task<Workspace?> ReadWorkspaceJsonAsync(Guid id, string folderPath)
    {
        string wsPath = Path.Combine(folderPath, ".note", "workspace.json");
        if (!File.Exists(wsPath))
        {
            return new Workspace
            {
                Id = id,
                Name = Path.GetFileName(folderPath.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)),
                Icon = "\uE821",
                CreatedAt = DateTime.UtcNow,
                UpdatedAt = DateTime.UtcNow
            };
        }

        try
        {
            string json = await File.ReadAllTextAsync(wsPath);
            var wsJson = JsonSerializer.Deserialize<WorkspaceJson>(json);
            if (wsJson == null) return null;
            return new Workspace
            {
                Id = wsJson.Id == Guid.Empty ? id : wsJson.Id,
                Name = wsJson.Name,
                Icon = wsJson.Icon,
                CreatedAt = wsJson.CreatedAt,
                UpdatedAt = wsJson.UpdatedAt
            };
        }
        catch
        {
            return null;
        }
    }
}
