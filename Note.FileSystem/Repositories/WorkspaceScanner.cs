using Note.Data.Models;
using Note.FileSystem.Frontmatter;
using Note.FileSystem.Helpers;
using System.Text.Json;

namespace Note.FileSystem.Repositories;

public class WorkspaceScanResult
{
    public List<Note.Data.Models.Page> AllPages { get; } = new();
    public Dictionary<Guid, string> IdToRelativePath { get; } = new();
    public HashSet<Guid> Favorites { get; } = new();
}

public static class WorkspaceScanner
{
    public static async Task<WorkspaceScanResult> ScanAsync(string workspaceRoot)
    {
        var result = new WorkspaceScanResult();

        // Load favorites
        string favPath = Path.Combine(workspaceRoot, ".note", "favorites.json");
        if (File.Exists(favPath))
        {
            string json = await File.ReadAllTextAsync(favPath);
            var favs = JsonSerializer.Deserialize<List<string>>(json);
            if (favs != null)
                foreach (var s in favs)
                    if (Guid.TryParse(s, out var fid))
                        result.Favorites.Add(fid);
        }

        var dirToGuid = new Dictionary<string, Guid>(StringComparer.OrdinalIgnoreCase);
        await ScanDirectoryAsync(workspaceRoot, workspaceRoot, null, dirToGuid, result);

        return result;
    }

    private static async Task ScanDirectoryAsync(
        string workspaceRoot,
        string dirPath,
        Guid? parentId,
        Dictionary<string, Guid> dirToGuid,
        WorkspaceScanResult result)
    {
        // Process _index.md (folder page) first if we're not at root
        if (!string.Equals(dirPath, workspaceRoot, StringComparison.OrdinalIgnoreCase))
        {
            string indexPath = Path.Combine(dirPath, "_index.md");
            if (File.Exists(indexPath))
            {
                try
                {
                    string content = await File.ReadAllTextAsync(indexPath);
                    var (meta, body) = FrontmatterParser.Parse(content);
                    var page = BuildPage(meta, body, indexPath, workspaceRoot, parentId, isFolder: true);
                    page.Title = Path.GetFileName(dirPath);
                    dirToGuid[dirPath] = page.Id;
                    result.AllPages.Add(page);
                    result.IdToRelativePath[page.Id] = Path.GetRelativePath(workspaceRoot, indexPath);
                    if (result.Favorites.Contains(page.Id)) page.IsFavorite = true;
                }
                catch { /* skip unreadable folder index */ }
            }
            else
            {
                // No _index.md, create a synthetic folder id
                var folderId = Guid.NewGuid();
                dirToGuid[dirPath] = folderId;
                // Create synthetic folder page
                var folderPage = new Note.Data.Models.Page
                {
                    Id = folderId,
                    Title = Path.GetFileName(dirPath),
                    Icon = "\uE8B7",
                    IsFolder = true,
                    ParentId = parentId,
                    SortOrder = 0,
                    CreatedAt = Directory.GetCreationTimeUtc(dirPath),
                    UpdatedAt = Directory.GetLastWriteTimeUtc(dirPath),
                    Content = string.Empty
                };
                result.AllPages.Add(folderPage);
                result.IdToRelativePath[folderId] = Path.GetRelativePath(workspaceRoot, dirPath) + "/_index.md";
                if (result.Favorites.Contains(folderId)) folderPage.IsFavorite = true;
            }
        }

        // Process .md files (not _index.md)
        Guid? fileParentId = string.Equals(dirPath, workspaceRoot, StringComparison.OrdinalIgnoreCase)
            ? null
            : (dirToGuid.TryGetValue(dirPath, out var pid) ? pid : (Guid?)null);

        foreach (string filePath in Directory.GetFiles(dirPath, "*.md").OrderBy(f => f))
        {
            if (Path.GetFileName(filePath).Equals("_index.md", StringComparison.OrdinalIgnoreCase))
                continue;

            try
            {
                string content = await File.ReadAllTextAsync(filePath);
                var (meta, body) = FrontmatterParser.Parse(content);
                var page = BuildPage(meta, body, filePath, workspaceRoot, fileParentId, isFolder: false);
                result.AllPages.Add(page);
                result.IdToRelativePath[page.Id] = Path.GetRelativePath(workspaceRoot, filePath);
                if (result.Favorites.Contains(page.Id)) page.IsFavorite = true;
            }
            catch { /* skip unreadable files */ }
        }

        // Recurse into subdirectories (skip .note)
        foreach (string subDir in Directory.GetDirectories(dirPath).OrderBy(d => d))
        {
            if (Path.GetFileName(subDir).Equals(".note", StringComparison.OrdinalIgnoreCase))
                continue;

            Guid? subParentId = string.Equals(dirPath, workspaceRoot, StringComparison.OrdinalIgnoreCase)
                ? null
                : (dirToGuid.TryGetValue(dirPath, out var pid2) ? pid2 : (Guid?)null);

            await ScanDirectoryAsync(workspaceRoot, subDir, subParentId, dirToGuid, result);
        }
    }

    private static Note.Data.Models.Page BuildPage(
        Dictionary<string, string> meta,
        string body,
        string filePath,
        string workspaceRoot,
        Guid? parentId,
        bool isFolder)
    {
        Guid id = meta.TryGetValue("id", out var idStr) && Guid.TryParse(idStr, out var g) ? g : Guid.NewGuid();
        string icon = meta.TryGetValue("icon", out var ic) ? ic : (isFolder ? "\uE8B7" : "\uE8A5");
        int sortOrder = meta.TryGetValue("sortOrder", out var so) && int.TryParse(so, out int si) ? si : 0;
        DateTime createdAt = meta.TryGetValue("createdAt", out var ca) && DateTime.TryParse(ca, null, System.Globalization.DateTimeStyles.RoundtripKind, out var cd) ? cd : File.GetCreationTimeUtc(filePath);
        DateTime updatedAt = meta.TryGetValue("updatedAt", out var ua) && DateTime.TryParse(ua, null, System.Globalization.DateTimeStyles.RoundtripKind, out var ud) ? ud : File.GetLastWriteTimeUtc(filePath);
        string title = isFolder
            ? Path.GetFileName(Path.GetDirectoryName(filePath) ?? filePath)
            : FileNameHelper.FileNameToTitle(Path.GetFileName(filePath));

        return new Note.Data.Models.Page
        {
            Id = id,
            Title = title,
            Icon = icon,
            SortOrder = sortOrder,
            CreatedAt = createdAt,
            UpdatedAt = updatedAt,
            Content = body,
            ParentId = parentId,
            IsFolder = isFolder
        };
    }
}
