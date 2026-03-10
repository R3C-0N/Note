using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using Note.Core.Models;
using Note.Core.Services;
using Note.Data.Models;

namespace Note.Core.ViewModels;

public partial class ShellViewModel(IPageService pageService, IWorkspaceService workspaceService) : ObservableObject
{
    [ObservableProperty]
    private Workspace? currentWorkspace;

    [ObservableProperty]
    private string searchText = string.Empty;

    [ObservableProperty]
    private bool isSearching;

    [ObservableProperty]
    private bool isIndexing;

    [ObservableProperty]
    private string indexingStatus = "";

    [ObservableProperty]
    private PageNode? selectedPage;

    private CancellationTokenSource? _searchCts;

    public ObservableCollection<PageNode> RootPages { get; } = new();
    public ObservableCollection<PageNode> FavoritePages { get; } = new();
    public ObservableCollection<PageNode> SearchResults { get; } = new();

    public async Task InitializeAsync()
    {
        CurrentWorkspace = await workspaceService.GetOrCreateDefaultWorkspaceAsync();
        IsIndexing = true;
        IndexingStatus = "Loading workspace...";
        try { await RefreshPagesAsync(); }
        finally { IsIndexing = false; IndexingStatus = ""; }
    }

    public async Task RefreshPagesAsync()
    {
        if (CurrentWorkspace == null) return;

        RootPages.Clear();
        FavoritePages.Clear();

        IEnumerable<PageNode> rootPages = await pageService.GetRootPagesAsync(CurrentWorkspace.Id);
        foreach (PageNode page in rootPages)
        {
            RootPages.Add(page);
        }

        IEnumerable<PageNode> favorites = await pageService.GetFavoritePagesAsync(CurrentWorkspace.Id);
        foreach (PageNode favorite in favorites)
        {
            FavoritePages.Add(favorite);
        }
    }

    [RelayCommand]
    private async Task CreatePageAsync()
    {
        if (CurrentWorkspace == null) return;

        Page page = await pageService.CreatePageAsync(CurrentWorkspace.Id, "Untitled");
        PageNode node = new PageNode
        {
            Id = page.Id,
            Title = page.Title,
            Icon = page.Icon
        };
        RootPages.Add(node);
        SelectedPage = node;
    }

    [RelayCommand]
    private async Task ImportPagesAsync(IEnumerable<(string Title, string Content)> files)
    {
        if (CurrentWorkspace == null) return;

        foreach (var (title, content) in files)
        {
            Page page = await pageService.CreatePageAsync(CurrentWorkspace.Id, title, content: content);
            PageNode node = new PageNode { Id = page.Id, Title = page.Title, Icon = page.Icon };
            RootPages.Add(node);
        }
    }

    [RelayCommand]
    private async Task CreateFolderAsync()
    {
        if (CurrentWorkspace == null) return;

        Page page = await pageService.CreateFolderAsync(CurrentWorkspace.Id, "New Folder");
        PageNode node = new PageNode
        {
            Id = page.Id,
            Title = page.Title,
            Icon = page.Icon,
            IsFolder = true
        };
        RootPages.Add(node);
        SelectedPage = node;
    }

    [RelayCommand]
    private async Task CreateSubFolderAsync(PageNode? parentNode)
    {
        if (CurrentWorkspace == null || parentNode == null) return;

        Page page = await pageService.CreateFolderAsync(CurrentWorkspace.Id, "New Folder", parentNode.Id);
        PageNode node = new PageNode
        {
            Id = page.Id,
            Title = page.Title,
            Icon = page.Icon,
            IsFolder = true,
            ParentId = parentNode.Id
        };
        parentNode.Children.Add(node);
        parentNode.IsExpanded = true;
        SelectedPage = node;
    }

    [RelayCommand]
    private async Task UpdateIconAsync((PageNode Node, string Icon) args)
    {
        await pageService.UpdateIconAsync(args.Node.Id, args.Icon);
        args.Node.Icon = args.Icon;

        PageNode? favoriteNode = FavoritePages.FirstOrDefault(f => f.Id == args.Node.Id);
        if (favoriteNode != null)
        {
            favoriteNode.Icon = args.Icon;
        }
    }

    [RelayCommand]
    private async Task CreateSubPageAsync(PageNode? parentNode)
    {
        if (CurrentWorkspace == null || parentNode == null) return;

        Page page = await pageService.CreatePageAsync(CurrentWorkspace.Id, "Untitled", parentNode.Id);
        PageNode node = new PageNode
        {
            Id = page.Id,
            Title = page.Title,
            Icon = page.Icon,
            ParentId = parentNode.Id
        };
        parentNode.Children.Add(node);
        parentNode.IsExpanded = true;
        SelectedPage = node;
    }

    [RelayCommand]
    private async Task DeletePageAsync(PageNode? node)
    {
        if (node == null) return;

        await pageService.DeletePageAsync(node.Id);

        // Remove from parent or root
        if (node.ParentId.HasValue)
        {
            PageNode? parent = FindNode(RootPages, node.ParentId.Value);
            parent?.Children.Remove(node);
        }
        else
        {
            RootPages.Remove(node);
        }

        // Also remove from favorites if applicable
        PageNode? favoriteNode = FavoritePages.FirstOrDefault(f => f.Id == node.Id);
        if (favoriteNode != null)
        {
            FavoritePages.Remove(favoriteNode);
        }

        if (SelectedPage?.Id == node.Id)
        {
            SelectedPage = null;
        }
    }

    [RelayCommand]
    private async Task MovePageAsync((PageNode Node, Guid? NewParentId, int NewSortOrder) args)
    {
        var (node, newParentId, newSortOrder) = args;

        Guid? oldParentId = node.ParentId;

        // Re-index the source collection (siblings left behind)
        if (oldParentId != newParentId)
        {
            var oldCollection = oldParentId == null
                ? RootPages
                : FindNode(RootPages, oldParentId.Value)?.Children;
            if (oldCollection != null)
                for (int i = 0; i < oldCollection.Count; i++)
                    await pageService.MovePageAsync(oldCollection[i].Id, oldParentId, i);
        }

        // Update the node's parent, then re-index all siblings in the destination
        node.ParentId = newParentId;
        var newCollection = newParentId == null
            ? RootPages
            : FindNode(RootPages, newParentId.Value)?.Children;
        if (newCollection != null)
            for (int i = 0; i < newCollection.Count; i++)
                await pageService.MovePageAsync(newCollection[i].Id, newParentId, i);
    }

    [RelayCommand]
    private async Task ToggleFavoriteAsync(PageNode? node)
    {
        if (node == null) return;

        await pageService.ToggleFavoriteAsync(node.Id);
        node.IsFavorite = !node.IsFavorite;

        if (node.IsFavorite)
        {
            if (!FavoritePages.Any(f => f.Id == node.Id))
            {
                FavoritePages.Add(node);
            }
        }
        else
        {
            PageNode? favoriteNode = FavoritePages.FirstOrDefault(f => f.Id == node.Id);
            if (favoriteNode != null)
            {
                FavoritePages.Remove(favoriteNode);
            }
        }
    }

    partial void OnSearchTextChanged(string value)
    {
        _searchCts?.Cancel();
        _searchCts = new CancellationTokenSource();
        _ = SearchAsync(value, _searchCts.Token);
    }

    private async Task SearchAsync(string searchTerm, CancellationToken cancellationToken)
    {
        if (CurrentWorkspace == null) return;

        if (string.IsNullOrWhiteSpace(searchTerm))
        {
            IsSearching = false;
            SearchResults.Clear();
            return;
        }

        IsSearching = true;
        SearchResults.Clear();

        try
        {
            IEnumerable<PageNode> results = await pageService.SearchPagesAsync(CurrentWorkspace.Id, searchTerm);
            if (cancellationToken.IsCancellationRequested) return;
            foreach (PageNode result in results)
            {
                SearchResults.Add(result);
            }
        }
        catch (OperationCanceledException)
        {
            // Search was cancelled by a newer search
        }
    }

    public void SelectPage(PageNode node)
    {
        if (SelectedPage != null)
        {
            SelectedPage.IsSelected = false;
        }
        SelectedPage = node;
        node.IsSelected = true;
    }

    private static PageNode? FindNode(IEnumerable<PageNode> nodes, Guid id)
    {
        foreach (PageNode node in nodes)
        {
            if (node.Id == id) return node;
            PageNode? found = FindNode(node.Children, id);
            if (found != null) return found;
        }
        return null;
    }
}
