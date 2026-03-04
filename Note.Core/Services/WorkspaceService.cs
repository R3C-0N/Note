using Note.Data.Models;
using Note.Data.Repositories;

namespace Note.Core.Services;

public class WorkspaceService(IWorkspaceRepository workspaceRepository) : IWorkspaceService
{
    public async Task<Workspace?> GetWorkspaceAsync(Guid id)
    {
        return await workspaceRepository.GetByIdAsync(id);
    }

    public async Task<Workspace> GetOrCreateDefaultWorkspaceAsync()
    {
        Workspace? workspace = await workspaceRepository.GetDefaultWorkspaceAsync();
        if (workspace == null)
        {
            workspace = await workspaceRepository.AddAsync(new Workspace
            {
                Name = "My Notes"
            });
        }
        return workspace;
    }

    public async Task<IEnumerable<Workspace>> GetAllWorkspacesAsync()
    {
        return await workspaceRepository.GetAllAsync();
    }

    public async Task<Workspace> CreateWorkspaceAsync(string name)
    {
        return await workspaceRepository.AddAsync(new Workspace { Name = name });
    }

    public async Task UpdateWorkspaceAsync(Guid id, string name)
    {
        Workspace? workspace = await workspaceRepository.GetByIdAsync(id);
        if (workspace != null)
        {
            workspace.Name = name;
            await workspaceRepository.UpdateAsync(workspace);
        }
    }

    public async Task DeleteWorkspaceAsync(Guid id)
    {
        await workspaceRepository.DeleteAsync(id);
    }
}
