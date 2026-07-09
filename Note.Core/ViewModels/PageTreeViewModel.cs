using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using Note.Core.Models;
using Note.Core.Services;

namespace Note.Core.ViewModels;

public partial class PageTreeViewModel(IPageService pageService) : ObservableObject
{
    [ObservableProperty]
    private PageNode? selectedNode;

    [ObservableProperty]
    private Guid workspaceId;

    public ObservableCollection<PageNode> Nodes { get; } = new();

    public event EventHandler<PageNode>? PageSelected;

    public async Task LoadPagesAsync(Guid workspaceId)
    {
        WorkspaceId = workspaceId;
        Nodes.Clear();

        IEnumerable<PageNode> pages = await pageService.GetRootPagesAsync(workspaceId);
        foreach (PageNode page in pages)
        {
            Nodes.Add(page);
        }
    }

    [RelayCommand]
    private void SelectNode(PageNode? node)
    {
        if (node == null) return;

        if (SelectedNode != null)
        {
            SelectedNode.IsSelected = false;
        }

        SelectedNode = node;
        node.IsSelected = true;
        PageSelected?.Invoke(this, node);
    }

    [RelayCommand]
    private void ToggleExpand(PageNode? node)
    {
        if (node != null)
        {
            node.IsExpanded = !node.IsExpanded;
        }
    }

    public PageNode? FindNode(Guid id)
    {
        return FindNodeRecursive(Nodes, id);
    }

    private static PageNode? FindNodeRecursive(IEnumerable<PageNode> nodes, Guid id)
    {
        foreach (PageNode node in nodes)
        {
            if (node.Id == id) return node;
            PageNode? found = FindNodeRecursive(node.Children, id);
            if (found != null) return found;
        }
        return null;
    }

    public void AddNode(PageNode node, Guid? parentId)
    {
        if (parentId.HasValue)
        {
            PageNode? parent = FindNode(parentId.Value);
            if (parent != null)
            {
                parent.Children.Add(node);
                parent.IsExpanded = true;
            }
        }
        else
        {
            Nodes.Add(node);
        }
    }

    public void RemoveNode(Guid id)
    {
        RemoveNodeRecursive(Nodes, id);
    }

    private static bool RemoveNodeRecursive(ObservableCollection<PageNode> nodes, Guid id)
    {
        PageNode? node = nodes.FirstOrDefault(n => n.Id == id);
        if (node != null)
        {
            nodes.Remove(node);
            return true;
        }

        foreach (PageNode parent in nodes)
        {
            if (RemoveNodeRecursive(parent.Children, id))
            {
                return true;
            }
        }

        return false;
    }
}
