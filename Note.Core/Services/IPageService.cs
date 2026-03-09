using Note.Core.Models;
using Note.Data.Models;

namespace Note.Core.Services;

public interface IPageService
{
    Task<Page?> GetPageAsync(Guid id);
    Task<IEnumerable<PageNode>> GetRootPagesAsync(Guid workspaceId);
    Task<IEnumerable<PageNode>> GetFavoritePagesAsync(Guid workspaceId);
    Task<IEnumerable<PageNode>> SearchPagesAsync(Guid workspaceId, string searchTerm);
    Task<Page> CreatePageAsync(Guid workspaceId, string title, Guid? parentId = null, string content = "");
    Task<Page> CreateFolderAsync(Guid workspaceId, string title, Guid? parentId = null);
    Task UpdatePageContentAsync(Guid id, string content);
    Task UpdateIconAsync(Guid id, string icon);
    Task UpdatePageTitleAsync(Guid id, string title);
    Task ToggleFavoriteAsync(Guid id);
    Task DeletePageAsync(Guid id);
    Task MovePageAsync(Guid pageId, Guid? newParentId, int newSortOrder);
}
