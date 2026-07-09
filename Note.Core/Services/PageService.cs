using Note.Core.Models;
using Note.Data.Models;
using Note.Data.Repositories;

namespace Note.Core.Services;

public class PageService(IPageRepository pageRepository) : IPageService
{
    public async Task<Page?> GetPageAsync(Guid id)
    {
        return await pageRepository.GetByIdAsync(id);
    }

    public async Task<IEnumerable<PageNode>> GetRootPagesAsync(Guid workspaceId)
    {
        IEnumerable<Page> pages = await pageRepository.GetRootPagesAsync(workspaceId);
        return pages.Select(MapToNode).ToList();
    }

    public async Task<IEnumerable<PageNode>> GetFavoritePagesAsync(Guid workspaceId)
    {
        IEnumerable<Page> pages = await pageRepository.GetFavoritesAsync(workspaceId);
        return pages.Select(p => new PageNode
        {
            Id = p.Id,
            Title = p.Title,
            Icon = p.Icon,
            IsFavorite = true,
            IsFolder = p.IsFolder,
            ParentId = p.ParentId,
            CreatedAt = p.CreatedAt
        }).ToList();
    }

    public async Task<IEnumerable<PageNode>> SearchPagesAsync(Guid workspaceId, string searchTerm)
    {
        if (string.IsNullOrWhiteSpace(searchTerm))
            return Enumerable.Empty<PageNode>();

        IEnumerable<Page> pages = await pageRepository.SearchAsync(workspaceId, searchTerm);
        return pages.Select(p => new PageNode
        {
            Id = p.Id,
            Title = p.Title,
            Icon = p.Icon,
            IsFavorite = p.IsFavorite,
            IsFolder = p.IsFolder,
            ParentId = p.ParentId,
            CreatedAt = p.CreatedAt
        }).ToList();
    }

    public async Task<Page> CreatePageAsync(Guid workspaceId, string title, Guid? parentId = null, string content = "")
    {
        int sortOrder = await pageRepository.GetNextSortOrderAsync(workspaceId, parentId);

        Page page = new Page
        {
            Title = title,
            Content = content,
            WorkspaceId = workspaceId,
            ParentId = parentId,
            SortOrder = sortOrder
        };

        return await pageRepository.AddAsync(page);
    }

    public async Task<Page> CreateFolderAsync(Guid workspaceId, string title, Guid? parentId = null)
    {
        int sortOrder = await pageRepository.GetNextSortOrderAsync(workspaceId, parentId);

        Page page = new Page
        {
            Title = title,
            Content = string.Empty,
            Icon = "\U0001F4C1",
            IsFolder = true,
            WorkspaceId = workspaceId,
            ParentId = parentId,
            SortOrder = sortOrder
        };

        return await pageRepository.AddAsync(page);
    }

    public async Task UpdateIconAsync(Guid id, string icon)
    {
        Page? page = await pageRepository.GetByIdAsync(id);
        if (page != null)
        {
            page.Icon = icon;
            await pageRepository.UpdateAsync(page);
        }
    }

    public async Task UpdatePageContentAsync(Guid id, string content)
    {
        Page? page = await pageRepository.GetByIdAsync(id);
        if (page != null)
        {
            page.Content = content;
            await pageRepository.UpdateAsync(page);
        }
    }

    public async Task UpdatePageTitleAsync(Guid id, string title)
    {
        Page? page = await pageRepository.GetByIdAsync(id);
        if (page != null)
        {
            page.Title = title;
            await pageRepository.UpdateAsync(page);
        }
    }

    public async Task ToggleFavoriteAsync(Guid id)
    {
        Page? page = await pageRepository.GetByIdAsync(id);
        if (page != null)
        {
            page.IsFavorite = !page.IsFavorite;
            await pageRepository.UpdateAsync(page);
        }
    }

    public async Task DeletePageAsync(Guid id)
    {
        await pageRepository.DeleteAsync(id);
    }

    public async Task MovePageAsync(Guid pageId, Guid? newParentId, int newSortOrder)
    {
        Page? page = await pageRepository.GetByIdAsync(pageId);
        if (page != null)
        {
            page.ParentId = newParentId;
            page.SortOrder = newSortOrder;
            await pageRepository.UpdateAsync(page);
        }
    }

    private static PageNode MapToNode(Page page)
    {
        PageNode node = new PageNode
        {
            Id = page.Id,
            Title = page.Title,
            Icon = page.Icon,
            IsFavorite = page.IsFavorite,
            IsFolder = page.IsFolder,
            ParentId = page.ParentId,
            CreatedAt = page.CreatedAt
        };

        foreach (Page child in page.Children.OrderBy(c => c.SortOrder))
        {
            node.Children.Add(MapToNode(child));
        }

        return node;
    }
}
