using Microsoft.EntityFrameworkCore;
using Note.Data.Models;

namespace Note.Data.Repositories;

public class PageRepository(NoteDbContext context) : IPageRepository
{
    public async Task<Page?> GetByIdAsync(Guid id)
    {
        return await context.Pages
            .FirstOrDefaultAsync(p => p.Id == id);
    }

    public async Task<Page?> GetByIdWithChildrenAsync(Guid id)
    {
        return await context.Pages
            .Include(p => p.Children.OrderBy(c => c.SortOrder))
            .FirstOrDefaultAsync(p => p.Id == id);
    }

    public async Task<IEnumerable<Page>> GetRootPagesAsync(Guid workspaceId)
    {
        return await context.Pages
            .Where(p => p.WorkspaceId == workspaceId && p.ParentId == null)
            .OrderBy(p => p.SortOrder)
            .Include(p => p.Children.OrderBy(c => c.SortOrder))
            .ToListAsync();
    }

    public async Task<IEnumerable<Page>> GetChildrenAsync(Guid parentId)
    {
        return await context.Pages
            .Where(p => p.ParentId == parentId)
            .OrderBy(p => p.SortOrder)
            .Include(p => p.Children.OrderBy(c => c.SortOrder))
            .ToListAsync();
    }

    public async Task<IEnumerable<Page>> GetFavoritesAsync(Guid workspaceId)
    {
        return await context.Pages
            .Where(p => p.WorkspaceId == workspaceId && p.IsFavorite)
            .OrderBy(p => p.Title)
            .ToListAsync();
    }

    public async Task<IEnumerable<Page>> SearchAsync(Guid workspaceId, string searchTerm)
    {
        string term = searchTerm.ToLowerInvariant();
        return await context.Pages
            .Where(p => p.WorkspaceId == workspaceId &&
                       (p.Title.ToLower().Contains(term) ||
                        p.Content.ToLower().Contains(term)))
            .OrderBy(p => p.Title)
            .Take(20)
            .ToListAsync();
    }

    public async Task<Page> AddAsync(Page page)
    {
        page.Id = Guid.NewGuid();
        page.CreatedAt = DateTime.UtcNow;
        page.UpdatedAt = DateTime.UtcNow;

        context.Pages.Add(page);
        await context.SaveChangesAsync();
        return page;
    }

    public async Task UpdateAsync(Page page)
    {
        page.UpdatedAt = DateTime.UtcNow;
        context.Pages.Update(page);
        await context.SaveChangesAsync();
    }

    public async Task DeleteAsync(Guid id)
    {
        Page? page = await context.Pages.FirstOrDefaultAsync(p => p.Id == id);
        if (page == null) return;

        // Collect all descendant IDs level by level (one query per tree depth)
        var allIds = new List<Guid> { id };
        var currentLevelIds = new List<Guid> { id };

        while (currentLevelIds.Count > 0)
        {
            List<Guid> childIds = await context.Pages
                .Where(p => p.ParentId != null && currentLevelIds.Contains(p.ParentId.Value))
                .Select(p => p.Id)
                .ToListAsync();
            allIds.AddRange(childIds);
            currentLevelIds = childIds;
        }

        // Batch delete all pages
        List<Page> pagesToDelete = await context.Pages
            .Where(p => allIds.Contains(p.Id))
            .ToListAsync();
        context.Pages.RemoveRange(pagesToDelete);
        await context.SaveChangesAsync();
    }

    public async Task<int> GetNextSortOrderAsync(Guid workspaceId, Guid? parentId)
    {
        int maxSortOrder = await context.Pages
            .Where(p => p.WorkspaceId == workspaceId && p.ParentId == parentId)
            .MaxAsync(p => (int?)p.SortOrder) ?? -1;
        return maxSortOrder + 1;
    }
}
