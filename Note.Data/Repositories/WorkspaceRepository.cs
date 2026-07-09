using Microsoft.EntityFrameworkCore;
using Note.Data.Models;

namespace Note.Data.Repositories;

public class WorkspaceRepository(NoteDbContext context) : IWorkspaceRepository
{
    public async Task<Workspace?> GetByIdAsync(Guid id)
    {
        return await context.Workspaces.FirstOrDefaultAsync(w => w.Id == id);
    }

    public async Task<IEnumerable<Workspace>> GetAllAsync()
    {
        return await context.Workspaces.OrderBy(w => w.Name).ToListAsync();
    }

    public async Task<Workspace?> GetDefaultWorkspaceAsync()
    {
        return await context.Workspaces.FirstOrDefaultAsync();
    }

    public async Task<Workspace> AddAsync(Workspace workspace)
    {
        workspace.Id = Guid.NewGuid();
        workspace.CreatedAt = DateTime.UtcNow;
        workspace.UpdatedAt = DateTime.UtcNow;

        context.Workspaces.Add(workspace);
        await context.SaveChangesAsync();
        return workspace;
    }

    public async Task UpdateAsync(Workspace workspace)
    {
        workspace.UpdatedAt = DateTime.UtcNow;
        context.Workspaces.Update(workspace);
        await context.SaveChangesAsync();
    }

    public async Task DeleteAsync(Guid id)
    {
        Workspace? workspace = await context.Workspaces.FindAsync(id);
        if (workspace != null)
        {
            context.Workspaces.Remove(workspace);
            await context.SaveChangesAsync();
        }
    }
}
