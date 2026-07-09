namespace Note.Core.Services;

public interface IWorkspacePathProvider
{
    string? GetWorkspaceFolderPath(Guid workspaceId);
    string? GetActiveWorkspaceFolderPath();
    Guid? GetActiveWorkspaceId();
    IReadOnlyList<(Guid Id, string FolderPath)> GetAllWorkspacePaths();
    Task RegisterWorkspaceAsync(Guid id, string folderPath);
    Task SetActiveWorkspaceAsync(Guid id);
    Task UnregisterWorkspaceAsync(Guid id);
    event EventHandler<Guid>? ActiveWorkspaceChanged;
}
