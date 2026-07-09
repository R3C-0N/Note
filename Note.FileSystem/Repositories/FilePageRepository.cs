using Note.Core.Services;
using Note.Data.Models;
using Note.Data.Repositories;
using Note.FileSystem.Frontmatter;
using Note.FileSystem.Helpers;
using Note.FileSystem.Models;
using System.Text.Json;

namespace Note.FileSystem.Repositories;

internal class WorkspacePageCache
{
    public bool IsLoaded { get; set; }
    public Dictionary<Guid, string> IdToRelativePath { get; } = new();
    public Dictionary<Guid, Page> PageById { get; } = new();
    public HashSet<Guid> Favorites { get; } = new();
}

public class FilePageRepository : IPageRepository
{
    private readonly IWorkspacePathProvider _pathProvider;
    private readonly Dictionary<Guid, WorkspacePageCache> _caches = new();
    private readonly JsonSerializerOptions _jsonOptions = new() { WriteIndented = true };

    public FilePageRepository(IWorkspacePathProvider pathProvider)
    {
        _pathProvider = pathProvider;
        _pathProvider.ActiveWorkspaceChanged += (_, id) =>
        {
            if (_caches.TryGetValue(id, out var c)) c.IsLoaded = false;
        };
    }

    private async Task<WorkspacePageCache> EnsureCacheLoadedAsync(Guid workspaceId)
    {
        if (!_caches.TryGetValue(workspaceId, out var cache))
        {
            cache = new WorkspacePageCache();
            _caches[workspaceId] = cache;
        }

        if (cache.IsLoaded) return cache;

        string? root = _pathProvider.GetWorkspaceFolderPath(workspaceId);
        if (root == null || !Directory.Exists(root))
        {
            cache.IsLoaded = true;
            return cache;
        }

        var result = await WorkspaceScanner.ScanAsync(root);

        cache.IdToRelativePath.Clear();
        cache.PageById.Clear();
        cache.Favorites.Clear();

        foreach (var page in result.AllPages)
        {
            page.WorkspaceId = workspaceId;
            cache.PageById[page.Id] = page;
        }
        foreach (var kvp in result.IdToRelativePath)
            cache.IdToRelativePath[kvp.Key] = kvp.Value;
        foreach (var fav in result.Favorites)
            cache.Favorites.Add(fav);

        cache.IsLoaded = true;
        return cache;
    }

    private static List<Page> BuildPageTree(IEnumerable<Page> allPages)
    {
        var pageList = allPages.ToList();
        
        List<Page> roots = pageList.Where(p => p.ParentId == null).ToList();
        Dictionary<Guid, List<Page>> byParent = pageList.Where(p => p.ParentId is not null)
                                                         .GroupBy(p => p.ParentId)
                                                         .ToDictionary(g => g.Key!.Value, g => g.ToList());

        void AttachChildren(Page p)
        {
            p.Children.Clear();
            if (byParent.TryGetValue(p.Id, out var children))
                foreach (var child in children.OrderBy(c => c.SortOrder))
                {
                    p.Children.Add(child);
                    AttachChildren(child);
                }
        }

        foreach (var root in roots) AttachChildren(root);
        return roots;
    }

    public async Task<IEnumerable<Page>> GetRootPagesAsync(Guid workspaceId)
    {
        var cache = await EnsureCacheLoadedAsync(workspaceId);
        return BuildPageTree(cache.PageById.Values);
    }

    public async Task<IEnumerable<Page>> GetChildrenAsync(Guid parentId)
    {
        var activeId = _pathProvider.GetActiveWorkspaceId();
        if (activeId == null) return Enumerable.Empty<Page>();
        var cache = await EnsureCacheLoadedAsync(activeId.Value);
        return cache.PageById.Values.Where(p => p.ParentId == parentId).OrderBy(p => p.SortOrder).ToList();
    }

    public async Task<Page?> GetByIdAsync(Guid id)
    {
        var activeId = _pathProvider.GetActiveWorkspaceId();
        if (activeId == null) return null;
        var cache = await EnsureCacheLoadedAsync(activeId.Value);
        return cache.PageById.TryGetValue(id, out var p) ? p : null;
    }

    public async Task<Page?> GetByIdWithChildrenAsync(Guid id)
    {
        var activeId = _pathProvider.GetActiveWorkspaceId();
        if (activeId == null) return null;
        var cache = await EnsureCacheLoadedAsync(activeId.Value);
        if (!cache.PageById.TryGetValue(id, out var page)) return null;
        BuildPageTree(cache.PageById.Values);
        return page;
    }

    public async Task<IEnumerable<Page>> GetFavoritesAsync(Guid workspaceId)
    {
        var cache = await EnsureCacheLoadedAsync(workspaceId);
        return cache.PageById.Values
            .Where(p => cache.Favorites.Contains(p.Id))
            .OrderBy(p => p.Title)
            .ToList();
    }

    public async Task<IEnumerable<Page>> SearchAsync(Guid workspaceId, string searchTerm)
    {
        var cache = await EnsureCacheLoadedAsync(workspaceId);
        string? root = _pathProvider.GetWorkspaceFolderPath(workspaceId);
        if (root == null) return Enumerable.Empty<Page>();

        string indexPath = Path.Combine(root, ".note", "index.json");
        if (File.Exists(indexPath))
        {
            try
            {
                string json = await File.ReadAllTextAsync(indexPath);
                var entries = JsonSerializer.Deserialize<List<IndexEntry>>(json);
                if (entries != null)
                {
                    var term = searchTerm.ToLowerInvariant();
                    var matchedIds = entries
                        .Where(e => e.Title.ToLowerInvariant().Contains(term) || e.ContentSnippet.ToLowerInvariant().Contains(term))
                        .Select(e => e.Id)
                        .Take(20)
                        .ToHashSet();

                    return cache.PageById.Values
                        .Where(p => matchedIds.Contains(p.Id))
                        .OrderBy(p => p.Title)
                        .ToList();
                }
            }
            catch { }
        }

        var lowerTerm = searchTerm.ToLowerInvariant();
        return cache.PageById.Values
            .Where(p => p.Title.ToLowerInvariant().Contains(lowerTerm))
            .OrderBy(p => p.Title)
            .Take(20)
            .ToList();
    }

    public async Task<int> GetNextSortOrderAsync(Guid workspaceId, Guid? parentId)
    {
        var cache = await EnsureCacheLoadedAsync(workspaceId);
        var siblings = cache.PageById.Values.Where(p => p.ParentId == parentId).ToList();
        return siblings.Count == 0 ? 0 : siblings.Max(p => p.SortOrder) + 1;
    }

    public async Task<Page> AddAsync(Page page)
    {
        var workspaceId = page.WorkspaceId != Guid.Empty ? page.WorkspaceId : (_pathProvider.GetActiveWorkspaceId() ?? Guid.Empty);
        if (workspaceId == Guid.Empty) throw new InvalidOperationException("No active workspace");

        var cache = await EnsureCacheLoadedAsync(workspaceId);
        string? root = _pathProvider.GetWorkspaceFolderPath(workspaceId);
        if (root == null) throw new InvalidOperationException("Workspace folder not found");

        if (page.Id == Guid.Empty) page.Id = Guid.NewGuid();
        if (page.CreatedAt == default) page.CreatedAt = DateTime.UtcNow;
        if (page.UpdatedAt == default) page.UpdatedAt = DateTime.UtcNow;
        page.WorkspaceId = workspaceId;

        string parentDir;
        if (page.ParentId == null)
        {
            parentDir = root;
        }
        else if (cache.IdToRelativePath.TryGetValue(page.ParentId.Value, out var parentRelPath))
        {
            string fullParentPath = Path.Combine(root, parentRelPath);
            if (Path.GetFileName(fullParentPath).Equals("_index.md", StringComparison.OrdinalIgnoreCase))
                parentDir = Path.GetDirectoryName(fullParentPath)!;
            else
                parentDir = Path.GetDirectoryName(fullParentPath)!;
        }
        else
        {
            parentDir = root;
        }

        Directory.CreateDirectory(parentDir);

        string relativePath;
        if (page.IsFolder)
        {
            string folderName = FileNameHelper.TitleToFolderName(page.Title);
            var existingFolderNames = Directory.GetDirectories(parentDir).Select(d => Path.GetFileName(d)).ToHashSet(StringComparer.OrdinalIgnoreCase);
            folderName = FileNameHelper.MakeUnique(folderName, existingFolderNames);
            string folderPath = Path.Combine(parentDir, folderName);
            Directory.CreateDirectory(folderPath);

            string indexFilePath = Path.Combine(folderPath, "_index.md");
            await WritePageFileAsync(indexFilePath, page);
            relativePath = Path.GetRelativePath(root, indexFilePath);
        }
        else
        {
            string fileName = FileNameHelper.TitleToFileName(page.Title);
            var existingFileNames = Directory.GetFiles(parentDir, "*.md").Select(f => Path.GetFileName(f)).ToHashSet(StringComparer.OrdinalIgnoreCase);
            fileName = FileNameHelper.MakeUnique(fileName, existingFileNames);
            string filePath = Path.Combine(parentDir, fileName);
            await WritePageFileAsync(filePath, page);
            relativePath = Path.GetRelativePath(root, filePath);
        }

        cache.IdToRelativePath[page.Id] = relativePath;
        cache.PageById[page.Id] = page;
        if (page.IsFavorite) cache.Favorites.Add(page.Id);

        await AppendToIndexAsync(root, page, relativePath);

        return page;
    }

    public async Task UpdateAsync(Page page)
    {
        var workspaceId = page.WorkspaceId != Guid.Empty ? page.WorkspaceId : (_pathProvider.GetActiveWorkspaceId() ?? Guid.Empty);
        if (workspaceId == Guid.Empty) return;

        var cache = await EnsureCacheLoadedAsync(workspaceId);
        string? root = _pathProvider.GetWorkspaceFolderPath(workspaceId);
        if (root == null) return;

        if (!cache.IdToRelativePath.TryGetValue(page.Id, out var oldRelPath)) return;

        string oldFullPath = Path.Combine(root, oldRelPath);
        page.UpdatedAt = DateTime.UtcNow;

        // Handle parent change → physically move file/folder to new directory
        string oldFileDir = page.IsFolder
            ? Path.GetDirectoryName(Path.GetDirectoryName(oldFullPath)!)!   // dir containing the folder
            : Path.GetDirectoryName(oldFullPath)!;

        string newFileDir;
        if (page.ParentId == null)
        {
            newFileDir = root;
        }
        else if (cache.IdToRelativePath.TryGetValue(page.ParentId.Value, out var parentRelPath))
        {
            // Parent's path is its _index.md; the folder dir is one level up from that file
            newFileDir = Path.GetDirectoryName(Path.Combine(root, parentRelPath))!;
        }
        else
        {
            newFileDir = root;
        }

        if (!string.Equals(oldFileDir, newFileDir, StringComparison.OrdinalIgnoreCase) && Directory.Exists(newFileDir))
        {
            if (page.IsFolder)
            {
                string folderDir = Path.GetDirectoryName(oldFullPath)!;
                string folderName = Path.GetFileName(folderDir);
                string newFolderDir = Path.Combine(newFileDir, folderName);
                if (!Directory.Exists(newFolderDir))
                {
                    Directory.Move(folderDir, newFolderDir);
                    string oldPrefix = Path.GetRelativePath(root, folderDir);
                    string newPrefix = Path.GetRelativePath(root, newFolderDir);
                    foreach (var kvp in cache.IdToRelativePath.Where(k => k.Value.StartsWith(oldPrefix, StringComparison.OrdinalIgnoreCase)).ToList())
                        cache.IdToRelativePath[kvp.Key] = newPrefix + kvp.Value[oldPrefix.Length..];
                }
            }
            else
            {
                string fileName = Path.GetFileName(oldFullPath);
                string newFilePath = Path.Combine(newFileDir, fileName);
                if (!File.Exists(newFilePath))
                {
                    File.Move(oldFullPath, newFilePath);
                    cache.IdToRelativePath[page.Id] = Path.GetRelativePath(root, newFilePath);
                }
            }
            oldFullPath = Path.Combine(root, cache.IdToRelativePath[page.Id]);
        }

        // Handle title change → rename file/folder (compare disk name vs desired name)
        bool titleChanged;
        if (page.IsFolder)
        {
            string currentFolderName = Path.GetFileName(Path.GetDirectoryName(oldFullPath)!);
            string desiredFolderName = FileNameHelper.TitleToFolderName(page.Title);
            titleChanged = !string.Equals(currentFolderName, desiredFolderName, StringComparison.OrdinalIgnoreCase);
        }
        else
        {
            string currentFileName = Path.GetFileName(oldFullPath);
            string desiredFileName = FileNameHelper.TitleToFileName(page.Title);
            titleChanged = !string.Equals(currentFileName, desiredFileName, StringComparison.OrdinalIgnoreCase);
        }
        if (titleChanged)
        {
            string parentDirOfFile = Path.GetDirectoryName(oldFullPath)!;

            if (page.IsFolder)
            {
                string oldDirPath = parentDirOfFile;
                string newFolderName = FileNameHelper.TitleToFolderName(page.Title);
                string newDirPath = Path.Combine(Path.GetDirectoryName(oldDirPath)!, newFolderName);
                if (!string.Equals(oldDirPath, newDirPath, StringComparison.OrdinalIgnoreCase) && !Directory.Exists(newDirPath))
                {
                    Directory.Move(oldDirPath, newDirPath);
                    string oldPrefix = Path.GetRelativePath(root, oldDirPath);
                    string newPrefix = Path.GetRelativePath(root, newDirPath);
                    var keysToUpdate = cache.IdToRelativePath.Where(kvp => kvp.Value.StartsWith(oldPrefix, StringComparison.OrdinalIgnoreCase)).ToList();
                    foreach (var kvp in keysToUpdate)
                        cache.IdToRelativePath[kvp.Key] = newPrefix + kvp.Value[oldPrefix.Length..];
                }
            }
            else
            {
                string newFileName = FileNameHelper.TitleToFileName(page.Title);
                var existingNames = Directory.GetFiles(parentDirOfFile, "*.md")
                    .Select(f => Path.GetFileName(f))
                    .Where(n => !n.Equals(Path.GetFileName(oldFullPath), StringComparison.OrdinalIgnoreCase))
                    .ToHashSet(StringComparer.OrdinalIgnoreCase);
                newFileName = FileNameHelper.MakeUnique(newFileName, existingNames);
                string newFullPath = Path.Combine(parentDirOfFile, newFileName);
                if (!string.Equals(oldFullPath, newFullPath, StringComparison.OrdinalIgnoreCase))
                {
                    File.Move(oldFullPath, newFullPath);
                    string newRelPath = Path.GetRelativePath(root, newFullPath);
                    cache.IdToRelativePath[page.Id] = newRelPath;
                }
            }
        }

        string currentFullPath = Path.Combine(root, cache.IdToRelativePath[page.Id]);
        await WritePageFileAsync(currentFullPath, page);

        bool wasFavorite = cache.Favorites.Contains(page.Id);
        if (page.IsFavorite && !wasFavorite) cache.Favorites.Add(page.Id);
        else if (!page.IsFavorite && wasFavorite) cache.Favorites.Remove(page.Id);

        if (page.IsFavorite != wasFavorite)
            await WriteFavoritesAsync(root, cache.Favorites);

        cache.PageById[page.Id] = page;

        await UpdateIndexEntryAsync(root, page, cache.IdToRelativePath[page.Id]);
    }

    public async Task DeleteAsync(Guid id)
    {
        var workspaceId = _pathProvider.GetActiveWorkspaceId();
        if (workspaceId == null) return;

        var cache = await EnsureCacheLoadedAsync(workspaceId.Value);
        string? root = _pathProvider.GetWorkspaceFolderPath(workspaceId.Value);
        if (root == null) return;

        if (!cache.IdToRelativePath.TryGetValue(id, out var relPath)) return;
        string fullPath = Path.Combine(root, relPath);

        var pageToDelete = cache.PageById.TryGetValue(id, out var p) ? p : null;

        if (pageToDelete?.IsFolder == true)
        {
            string dirPath = Path.GetDirectoryName(fullPath)!;
            if (Directory.Exists(dirPath))
            {
                string relDirPrefix = Path.GetRelativePath(root, dirPath);
                var idsToRemove = cache.IdToRelativePath
                    .Where(kvp => kvp.Value.StartsWith(relDirPrefix, StringComparison.OrdinalIgnoreCase))
                    .Select(kvp => kvp.Key)
                    .ToList();
                foreach (var rmId in idsToRemove)
                {
                    cache.IdToRelativePath.Remove(rmId);
                    cache.PageById.Remove(rmId);
                    cache.Favorites.Remove(rmId);
                }
                Directory.Delete(dirPath, recursive: true);
            }
        }
        else
        {
            if (File.Exists(fullPath)) File.Delete(fullPath);
            cache.IdToRelativePath.Remove(id);
            cache.PageById.Remove(id);
            cache.Favorites.Remove(id);
        }

        await WriteFavoritesAsync(root, cache.Favorites);
        await RemoveFromIndexAsync(root, id);
    }

    private async Task WritePageFileAsync(string filePath, Page page)
    {
        var meta = new Dictionary<string, string>
        {
            ["id"] = page.Id.ToString(),
            ["icon"] = page.Icon,
            ["sortOrder"] = page.SortOrder.ToString(),
            ["createdAt"] = page.CreatedAt.ToString("O"),
            ["updatedAt"] = page.UpdatedAt.ToString("O")
        };
        if (page.IsFolder) meta["isFolder"] = "true";

        string content = FrontmatterParser.Serialize(meta, page.Content ?? string.Empty);
        await File.WriteAllTextAsync(filePath, content);
    }

    private async Task WriteFavoritesAsync(string root, HashSet<Guid> favorites)
    {
        string favPath = Path.Combine(root, ".note", "favorites.json");
        var list = favorites.Select(g => g.ToString()).ToList();
        await File.WriteAllTextAsync(favPath, JsonSerializer.Serialize(list, _jsonOptions));
    }

    private async Task AppendToIndexAsync(string root, Page page, string relativePath)
    {
        string indexPath = Path.Combine(root, ".note", "index.json");
        var entries = await ReadIndexAsync(indexPath);
        entries.RemoveAll(e => e.Id == page.Id);
        entries.Add(new IndexEntry
        {
            Id = page.Id,
            RelativePath = relativePath,
            Title = page.Title,
            ContentSnippet = page.Content?.Length > 200 ? page.Content[..200] : (page.Content ?? string.Empty)
        });
        await File.WriteAllTextAsync(indexPath, JsonSerializer.Serialize(entries, _jsonOptions));
    }

    private async Task UpdateIndexEntryAsync(string root, Page page, string relativePath)
    {
        await AppendToIndexAsync(root, page, relativePath);
    }

    private async Task RemoveFromIndexAsync(string root, Guid id)
    {
        string indexPath = Path.Combine(root, ".note", "index.json");
        var entries = await ReadIndexAsync(indexPath);
        entries.RemoveAll(e => e.Id == id);
        await File.WriteAllTextAsync(indexPath, JsonSerializer.Serialize(entries, _jsonOptions));
    }

    private async Task<List<IndexEntry>> ReadIndexAsync(string indexPath)
    {
        if (!File.Exists(indexPath)) return new List<IndexEntry>();
        try
        {
            string json = await File.ReadAllTextAsync(indexPath);
            return JsonSerializer.Deserialize<List<IndexEntry>>(json) ?? new List<IndexEntry>();
        }
        catch
        {
            return new List<IndexEntry>();
        }
    }
}
