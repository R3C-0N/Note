using System;
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml.Controls;
using Note.Core.Models;

namespace Note.App.Controls;

public sealed partial class PageTreeView : UserControl
{
    public event EventHandler<PageNode>? PageSelected;

    public ObservableCollection<PageNode>? ItemsSource
    {
        get => Tree.ItemsSource as ObservableCollection<PageNode>;
        set => Tree.ItemsSource = value;
    }

    public PageTreeView()
    {
        InitializeComponent();
    }

    private void Tree_ItemInvoked(TreeView sender, TreeViewItemInvokedEventArgs args)
    {
        if (args.InvokedItem is PageNode node)
        {
            PageSelected?.Invoke(this, node);
        }
    }
}
