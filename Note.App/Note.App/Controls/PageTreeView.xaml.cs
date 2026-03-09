using System;
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Note.Core.Models;

namespace Note.App.Controls;

public sealed partial class PageTreeView : UserControl
{
    public static readonly DependencyProperty ShowIconsProperty =
        DependencyProperty.Register(nameof(ShowIcons), typeof(bool), typeof(PageTreeView),
            new PropertyMetadata(true, OnShowIconsChanged));

    public bool ShowIcons
    {
        get => (bool)GetValue(ShowIconsProperty);
        set => SetValue(ShowIconsProperty, value);
    }

    private static void OnShowIconsChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var control = (PageTreeView)d;
        var template = (bool)e.NewValue
            ? (DataTemplate)control.Resources["WithIconsTemplate"]
            : (DataTemplate)control.Resources["WithoutIconsTemplate"];

        // Swap template and refresh items to apply the new template
        var source = control.Tree.ItemsSource;
        control.Tree.ItemsSource = null;
        control.Tree.ItemTemplate = template;
        control.Tree.ItemsSource = source;
    }

    public event EventHandler<PageNode>? PageSelected;
    public event EventHandler<PageNode>? CreateSubPageRequested;
    public event EventHandler<PageNode>? CreateSubFolderRequested;
    public event EventHandler<PageNode>? DeleteRequested;
    public event EventHandler<PageNode>? FavoriteToggleRequested;
    public event EventHandler<(PageNode Node, FrameworkElement Target)>? IconChangeRequested;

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

    private void IconButton_Click(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement element && element.Tag is PageNode node)
        {
            IconChangeRequested?.Invoke(this, (node, element));
        }
    }

    private void Item_RightTapped(object sender, RightTappedRoutedEventArgs e)
    {
        e.Handled = true;

        if (sender is not FrameworkElement element || element.Tag is not PageNode node)
            return;

        var menu = new MenuFlyout();

        var newPageItem = new MenuFlyoutItem { Text = "New Page inside" };
        newPageItem.Click += (s, args) => CreateSubPageRequested?.Invoke(this, node);
        menu.Items.Add(newPageItem);

        var newFolderItem = new MenuFlyoutItem { Text = "New Folder inside" };
        newFolderItem.Click += (s, args) => CreateSubFolderRequested?.Invoke(this, node);
        menu.Items.Add(newFolderItem);

        menu.Items.Add(new MenuFlyoutSeparator());

        var changeIconItem = new MenuFlyoutItem { Text = "Change Icon" };
        changeIconItem.Click += (s, args) => IconChangeRequested?.Invoke(this, (node, element));
        menu.Items.Add(changeIconItem);

        menu.Items.Add(new MenuFlyoutSeparator());

        var favoriteItem = new MenuFlyoutItem { Text = node.IsFavorite ? "Remove from Favorites" : "Add to Favorites" };
        favoriteItem.Click += (s, args) => FavoriteToggleRequested?.Invoke(this, node);
        menu.Items.Add(favoriteItem);

        var deleteItem = new MenuFlyoutItem { Text = "Delete" };
        deleteItem.Click += (s, args) => DeleteRequested?.Invoke(this, node);
        menu.Items.Add(deleteItem);

        menu.ShowAt(element, e.GetPosition(element));
    }
}
