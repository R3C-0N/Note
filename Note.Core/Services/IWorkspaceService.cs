using Note.Data.Models;

namespace Note.Core.Services;

public interface IWorkspaceService
{
    Task<Workspace?> GetWorkspaceAsync(Guid id);
    Task<Workspace> GetOrCreateDefaultWorkspaceAsync();
    Task<IEnumerable<Workspace>> GetAllWorkspacesAsync();
    Task<Workspace> CreateWorkspaceAsync(string name);
    Task UpdateWorkspaceAsync(Guid id, string name);
    Task DeleteWorkspaceAsync(Guid id);
}
