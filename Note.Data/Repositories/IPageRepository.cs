using Note.Data.Models;

namespace Note.Data.Repositories;

public interface IPageRepository
{
    Task<Page?> GetByIdAsync(Guid id);
    Task<Page?> GetByIdWithChildrenAsync(Guid id);
    Task<IEnumerable<Page>> GetRootPagesAsync(Guid workspaceId);
    Task<IEnumerable<Page>> GetChildrenAsync(Guid parentId);
    Task<IEnumerable<Page>> GetFavoritesAsync(Guid workspaceId);
    Task<IEnumerable<Page>> SearchAsync(Guid workspaceId, string searchTerm);
    Task<Page> AddAsync(Page page);
    Task UpdateAsync(Page page);
    Task DeleteAsync(Guid id);
    Task<int> GetNextSortOrderAsync(Guid workspaceId, Guid? parentId);
}