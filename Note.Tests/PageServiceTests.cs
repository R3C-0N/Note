using Microsoft.EntityFrameworkCore;
using Note.Core.Models;
using Note.Core.Services;
using Note.Data;
using Note.Data.Models;
using Note.Data.Repositories;
using Xunit;

namespace Note.Tests;

public class PageServiceTests : IDisposable
{
    private readonly NoteDbContext context;
    private readonly PageService pageService;
    private readonly WorkspaceService workspaceService;

    public PageServiceTests()
    {
        DbContextOptions<NoteDbContext> options = new DbContextOptionsBuilder<NoteDbContext>()
            .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString())
            .Options;

        context = new NoteDbContext(options);
        PageRepository pageRepository = new PageRepository(context);
        WorkspaceRepository workspaceRepository = new WorkspaceRepository(context);
        pageService = new PageService(pageRepository);
        workspaceService = new WorkspaceService(workspaceRepository);
    }

    [Fact]
    public async Task CreatePage_ShouldCreatePageWithCorrectProperties()
    {
        // Arrange
        Workspace workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();

        // Act
        Page page = await pageService.CreatePageAsync(workspace.Id, "Test Page");

        // Assert
        Assert.NotEqual(Guid.Empty, page.Id);
        Assert.Equal("Test Page", page.Title);
        Assert.Equal(workspace.Id, page.WorkspaceId);
        Assert.Null(page.ParentId);
    }

    [Fact]
    public async Task CreateSubPage_ShouldSetParentId()
    {
        // Arrange
        Workspace workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        Page parentPage = await pageService.CreatePageAsync(workspace.Id, "Parent");

        // Act
        Page childPage = await pageService.CreatePageAsync(workspace.Id, "Child", parentPage.Id);

        // Assert
        Assert.Equal(parentPage.Id, childPage.ParentId);
    }

    [Fact]
    public async Task UpdatePageContent_ShouldUpdateContent()
    {
        // Arrange
        Workspace workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        Page page = await pageService.CreatePageAsync(workspace.Id, "Test Page");
        string newContent = "# Hello World\n\nThis is **markdown** content.";

        // Act
        await pageService.UpdatePageContentAsync(page.Id, newContent);
        Page? updatedPage = await pageService.GetPageAsync(page.Id);

        // Assert
        Assert.Equal(newContent, updatedPage?.Content);
    }

    [Fact]
    public async Task ToggleFavorite_ShouldToggleFavoriteStatus()
    {
        // Arrange
        Workspace workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        Page page = await pageService.CreatePageAsync(workspace.Id, "Test Page");
        Assert.False(page.IsFavorite);

        // Act
        await pageService.ToggleFavoriteAsync(page.Id);
        Page? toggledPage = await pageService.GetPageAsync(page.Id);

        // Assert
        Assert.True(toggledPage?.IsFavorite);
    }

    [Fact]
    public async Task DeletePage_ShouldRemovePage()
    {
        // Arrange
        Workspace workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        Page page = await pageService.CreatePageAsync(workspace.Id, "Test Page");

        // Act
        await pageService.DeletePageAsync(page.Id);
        Page? deletedPage = await pageService.GetPageAsync(page.Id);

        // Assert
        Assert.Null(deletedPage);
    }

    [Fact]
    public async Task SearchPages_ShouldFindMatchingPages()
    {
        // Arrange
        Workspace workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        await pageService.CreatePageAsync(workspace.Id, "Meeting Notes");
        await pageService.CreatePageAsync(workspace.Id, "Project Ideas");
        await pageService.CreatePageAsync(workspace.Id, "Daily Notes");

        // Act
        IEnumerable<PageNode> results = await pageService.SearchPagesAsync(workspace.Id, "Notes");

        // Assert
        Assert.Equal(2, results.Count());
    }

    public void Dispose()
    {
        context.Dispose();
    }
}
