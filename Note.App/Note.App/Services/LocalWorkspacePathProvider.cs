using Note.Core.Services;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Windows.Storage;

namespace Note.App.Services;

public class LocalWorkspacePathProvider : IWorkspacePathProvider
{
    private readonly ApplicationDataContainer _settings = ApplicationData.Current.LocalSettings;
    private List<(Guid Id, string FolderPath)> _registry = new();
    private Guid? _activeId;
    private bool _loaded;

    public event EventHandler<Guid>? ActiveWorkspaceChanged;

    private void EnsureLoaded()
    {
        if (_loaded) return;
        _loaded = true;

        if (_settings.Values.TryGetValue("WorkspaceRegistry", out var regObj) && regObj is string regJson)
        {
            try
            {
                var list = JsonSerializer.Deserialize<List<WorkspaceEntry>>(regJson);
                if (list != null)
                    _registry = list.Select(e => (e.Id, e.Path)).ToList();
            }
            catch { }
        }

        if (_settings.Values.TryGetValue("ActiveWorkspaceId", out var activeObj) && activeObj is string activeStr)
        {
            if (Guid.TryParse(activeStr, out var id))
                _activeId = id;
        }
    }

    private async Task SaveAsync()
    {
        var list = _registry.Select(e => new WorkspaceEntry { Id = e.Id, Path = e.FolderPath }).ToList();
        _settings.Values["WorkspaceRegistry"] = JsonSerializer.Serialize(list);
        _settings.Values["ActiveWorkspaceId"] = _activeId?.ToString() ?? string.Empty;
        await Task.CompletedTask;
    }

    public string? GetWorkspaceFolderPath(Guid workspaceId)
    {
        EnsureLoaded();
        var entry = _registry.FirstOrDefault(e => e.Id == workspaceId);
        return entry.FolderPath;
    }

    public string? GetActiveWorkspaceFolderPath()
    {
        EnsureLoaded();
        if (_activeId == null) return null;
        return GetWorkspaceFolderPath(_activeId.Value);
    }

    public Guid? GetActiveWorkspaceId()
    {
        EnsureLoaded();
        return _activeId;
    }

    public IReadOnlyList<(Guid Id, string FolderPath)> GetAllWorkspacePaths()
    {
        EnsureLoaded();
        return _registry.AsReadOnly();
    }

    public async Task RegisterWorkspaceAsync(Guid id, string folderPath)
    {
        EnsureLoaded();
        _registry.RemoveAll(e => e.Id == id);
        _registry.Add((id, folderPath));
        await SaveAsync();
    }

    public async Task SetActiveWorkspaceAsync(Guid id)
    {
        EnsureLoaded();
        _activeId = id;
        await SaveAsync();
        ActiveWorkspaceChanged?.Invoke(this, id);
    }

    public async Task UnregisterWorkspaceAsync(Guid id)
    {
        EnsureLoaded();
        _registry.RemoveAll(e => e.Id == id);
        if (_activeId == id)
            _activeId = _registry.Count > 0 ? _registry[0].Id : (Guid?)null;
        await SaveAsync();
    }

    private class WorkspaceEntry
    {
        public Guid Id { get; set; }
        public string Path { get; set; } = string.Empty;
    }
}
