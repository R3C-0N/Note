using Note.Data.Models;

namespace Note.Data.Repositories;

public interface IWorkspaceRepository
{
    Task<Workspace?> GetByIdAsync(Guid id);
    Task<IEnumerable<Workspace>> GetAllAsync();
    Task<Workspace?> GetDefaultWorkspaceAsync();
    Task<Workspace> AddAsync(Workspace workspace);
    Task UpdateAsync(Workspace workspace);
    Task DeleteAsync(Guid id);
}