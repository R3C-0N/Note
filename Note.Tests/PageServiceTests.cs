using Microsoft.EntityFrameworkCore;
using Note.Core.Services;
using Note.Data;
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
        var options = new DbContextOptionsBuilder<NoteDbContext>()
            .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString())
            .Options;

        context = new NoteDbContext(options);
        var pageRepository = new PageRepository(context);
        var workspaceRepository = new WorkspaceRepository(context);
        pageService = new PageService(pageRepository);
        workspaceService = new WorkspaceService(workspaceRepository);
    }

    [Fact]
    public async Task CreatePage_ShouldCreatePageWithCorrectProperties()
    {
        // Arrange
        var workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();

        // Act
        var page = await pageService.CreatePageAsync(workspace.Id, "Test Page");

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
        var workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        var parentPage = await pageService.CreatePageAsync(workspace.Id, "Parent");

        // Act
        var childPage = await pageService.CreatePageAsync(workspace.Id, "Child", parentPage.Id);

        // Assert
        Assert.Equal(parentPage.Id, childPage.ParentId);
    }

    [Fact]
    public async Task UpdatePageContent_ShouldUpdateContent()
    {
        // Arrange
        var workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        var page = await pageService.CreatePageAsync(workspace.Id, "Test Page");
        var newContent = "# Hello World\n\nThis is **markdown** content.";

        // Act
        await pageService.UpdatePageContentAsync(page.Id, newContent);
        var updatedPage = await pageService.GetPageAsync(page.Id);

        // Assert
        Assert.Equal(newContent, updatedPage?.Content);
    }

    [Fact]
    public async Task ToggleFavorite_ShouldToggleFavoriteStatus()
    {
        // Arrange
        var workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        var page = await pageService.CreatePageAsync(workspace.Id, "Test Page");
        Assert.False(page.IsFavorite);

        // Act
        await pageService.ToggleFavoriteAsync(page.Id);
        var toggledPage = await pageService.GetPageAsync(page.Id);

        // Assert
        Assert.True(toggledPage?.IsFavorite);
    }

    [Fact]
    public async Task DeletePage_ShouldRemovePage()
    {
        // Arrange
        var workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        var page = await pageService.CreatePageAsync(workspace.Id, "Test Page");

        // Act
        await pageService.DeletePageAsync(page.Id);
        var deletedPage = await pageService.GetPageAsync(page.Id);

        // Assert
        Assert.Null(deletedPage);
    }

    [Fact]
    public async Task SearchPages_ShouldFindMatchingPages()
    {
        // Arrange
        var workspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        await pageService.CreatePageAsync(workspace.Id, "Meeting Notes");
        await pageService.CreatePageAsync(workspace.Id, "Project Ideas");
        await pageService.CreatePageAsync(workspace.Id, "Daily Notes");

        // Act
        var results = await pageService.SearchPagesAsync(workspace.Id, "Notes");

        // Assert
        Assert.Equal(2, results.Count());
    }

    public void Dispose()
    {
        context.Dispose();
    }
}
