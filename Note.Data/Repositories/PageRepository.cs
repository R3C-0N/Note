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
        Page? page = await context.Pages
            .Include(p => p.Children)
            .FirstOrDefaultAsync(p => p.Id == id);

        if (page != null)
        {
            // Recursively delete children
            await DeleteChildrenRecursive(page.Children.ToList());
            context.Pages.Remove(page);
            await context.SaveChangesAsync();
        }
    }

    private async Task DeleteChildrenRecursive(IEnumerable<Page> children)
    {
        foreach (Page child in children)
        {
            Page? childWithChildren = await context.Pages
                .Include(p => p.Children)
                .FirstOrDefaultAsync(p => p.Id == child.Id);

            if (childWithChildren != null)
            {
                await DeleteChildrenRecursive(childWithChildren.Children.ToList());
                context.Pages.Remove(childWithChildren);
            }
        }
    }

    public async Task<int> GetNextSortOrderAsync(Guid workspaceId, Guid? parentId)
    {
        int maxSortOrder = await context.Pages
            .Where(p => p.WorkspaceId == workspaceId && p.ParentId == parentId)
            .MaxAsync(p => (int?)p.SortOrder) ?? -1;
        return maxSortOrder + 1;
    }
}
