using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Media;
using Note.App.Controls;
using Note.Core.Models;
using Note.Core.Services;
using Note.Core.ViewModels;

namespace Note.App.Views;

public sealed partial class ShellPage
{
    public ShellViewModel? Vm;
    public ShellViewModel ViewModel => Vm ??= App.Current.Services.GetService<ShellViewModel>()!;
    private readonly Dictionary<Guid, (TabViewItem Tab, EditorPage Editor)> _tabs = new();
    private TabViewItem? _settingsTab;
    private ISettingsService _settings = null!;

    public ShellPage()
    {
        InitializeComponent();

        _settings = App.Current.Services.GetService<ISettingsService>()!;

        PageTree.CreateSubPageRequested += (s, node) => ViewModel.CreateSubPageCommand.Execute(node);
        PageTree.CreateSubFolderRequested += (s, node) => ViewModel.CreateSubFolderCommand.Execute(node);
        PageTree.DeleteRequested += async (s, node) => await HandleDeleteAsync(node);
        PageTree.FavoriteToggleRequested += (s, node) => ViewModel.ToggleFavoriteCommand.Execute(node);
        PageTree.IconChangeRequested += PageTree_IconChangeRequested;

        _settings.SettingChanged += OnSettingChanged;

        Loaded += (sender, args) => _ = ShellPage_Loaded(sender, args);
    }

    private async Task ShellPage_Loaded(object sender, RoutedEventArgs e)
    {
        await ViewModel.InitializeAsync();
        ApplyAllSettings();
        UpdateFavoritesVisibility();
        ViewModel.PropertyChanged += (s, e) =>
        {
            if (e.PropertyName == nameof(ViewModel.IsSearching))
            {
                UpdateSearchVisibility();
            }
        };
    }

    private void ApplyAllSettings()
    {
        PageTree.ShowIcons = _settings.ShowPageIconsInSidebar;
        UpdateCreationDateVisibility(_settings.ShowPageCreationDate);
    }

    private void OnSettingChanged(object? sender, string key)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            switch (key)
            {
                case "ShowFavoritesSection":
                    UpdateFavoritesVisibility();
                    break;
                case "ShowPageIconsInSidebar":
                    PageTree.ShowIcons = _settings.ShowPageIconsInSidebar;
                    break;
                case "ShowPageCreationDate":
                    UpdateCreationDateVisibility(_settings.ShowPageCreationDate);
                    break;
            }
        });
    }

    private async Task HandleDeleteAsync(PageNode? node)
    {
        if (node == null) return;

        if (_settings.ConfirmBeforeDelete)
        {
            var dialog = new ContentDialog
            {
                Title = "Delete page",
                Content = $"Are you sure you want to delete \"{node.Title}\"? This cannot be undone.",
                PrimaryButtonText = "Delete",
                CloseButtonText = "Cancel",
                DefaultButton = ContentDialogButton.Close,
                XamlRoot = XamlRoot
            };
            var result = await dialog.ShowAsync();
            if (result != ContentDialogResult.Primary) return;
        }

        ViewModel.DeletePageCommand.Execute(node);
    }

    private void UpdateCreationDateVisibility(bool visible)
    {
        foreach (var node in ViewModel.RootPages.Concat(ViewModel.FavoritePages).Concat(ViewModel.SearchResults))
        {
            SetCreationDateVisibilityRecursive(node, visible);
        }
    }

    private static void SetCreationDateVisibilityRecursive(PageNode node, bool visible)
    {
        node.IsCreationDateVisible = visible;
        foreach (var child in node.Children)
            SetCreationDateVisibilityRecursive(child, visible);
    }

    private void UpdateSearchVisibility()
    {
        if (ViewModel.IsSearching)
        {
            SearchResultsList.Visibility = Visibility.Visible;
            PagesTreeScroller.Visibility = Visibility.Collapsed;
            FavoritesSection.Visibility = Visibility.Collapsed;
        }
        else
        {
            SearchResultsList.Visibility = Visibility.Collapsed;
            PagesTreeScroller.Visibility = Visibility.Visible;
            UpdateFavoritesVisibility();
        }
    }

    private void SearchBox_TextChanged(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        ViewModel.SearchText = sender.Text;
    }

    private void FavoritesList_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (FavoritesList.SelectedItem is PageNode node)
        {
            NavigateToPage(node);
        }
    }

    private void SearchResultsList_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (SearchResultsList.SelectedItem is PageNode node)
        {
            NavigateToPage(node);
        }
    }

    private void PageTree_PageSelected(object sender, PageNode node)
    {
        NavigateToPage(node);
    }

    private void PageTree_IconChangeRequested(object? sender, (PageNode Node, FrameworkElement Target) args)
    {
        var picker = new EmojiPickerFlyout();
        picker.EmojiSelected += (s, emoji) => ViewModel.UpdateIconCommand.Execute((args.Node, emoji));
        picker.ShowAt(args.Target);
    }

    private void SplitButton_Click(SplitButton sender, SplitButtonClickEventArgs args)
    {
        ViewModel.CreatePageCommand.Execute(null);
    }

    private void NewPage_Click(object sender, RoutedEventArgs e)
    {
        ViewModel.CreatePageCommand.Execute(null);
    }

    private void NewFolder_Click(object sender, RoutedEventArgs e)
    {
        ViewModel.CreateFolderCommand.Execute(null);
    }

    private void SettingsButton_Click(object sender, RoutedEventArgs e)
    {
        OpenSettingsTab();
    }

    private void OpenSettingsTab()
    {
        if (_settingsTab != null && PageTabView.TabItems.Contains(_settingsTab))
        {
            PageTabView.SelectedItem = _settingsTab;
            return;
        }

        var settingsPage = new SettingsPage();

        var header = new StackPanel { Orientation = Orientation.Horizontal };
        header.Children.Add(new FontIcon
        {
            Glyph = "\uE713",
            FontSize = 13,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 6, 0)
        });
        header.Children.Add(new TextBlock
        {
            Text = "Settings",
            VerticalAlignment = VerticalAlignment.Center
        });

        _settingsTab = new TabViewItem { Header = header, Content = settingsPage };
        PageTabView.TabItems.Add(_settingsTab);
        EmptyState.Visibility = Visibility.Collapsed;
        PageTabView.SelectedItem = _settingsTab;
    }

    private void NavigateToPage(PageNode node)
    {
        ViewModel.SelectPage(node);

        if (_tabs.TryGetValue(node.Id, out var existing))
        {
            PageTabView.SelectedItem = existing.Tab;
            return;
        }

        var editor = new EditorPage();
        editor.ViewModel.OnTitleChange += UpdateTitle;
        editor.ViewModel.OnFavoriteToggle += pageNode => ViewModel.ToggleFavoriteCommand.Execute(pageNode);
        var capturedId = node.Id;
        editor.ViewModel.OnIconChange += icon => UpdateIconForPage(capturedId, icon);

        var iconBlock = new TextBlock
        {
            FontFamily = new FontFamily("Segoe UI Emoji, Segoe MDL2 Assets"),
            FontSize = 13,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 6, 0)
        };
        iconBlock.SetBinding(TextBlock.TextProperty,
            new Binding { Source = node, Path = new PropertyPath("Icon"), Mode = BindingMode.OneWay });

        var titleBlock = new TextBlock
        {
            VerticalAlignment = VerticalAlignment.Center,
            MaxWidth = 160,
            TextTrimming = TextTrimming.CharacterEllipsis
        };
        titleBlock.SetBinding(TextBlock.TextProperty,
            new Binding { Source = node, Path = new PropertyPath("Title"), Mode = BindingMode.OneWay });

        var header = new StackPanel { Orientation = Orientation.Horizontal };
        header.Children.Add(iconBlock);
        header.Children.Add(titleBlock);

        var tabItem = new TabViewItem { Header = header, Content = editor, Tag = node };
        PageTabView.TabItems.Add(tabItem);
        _tabs[node.Id] = (tabItem, editor);

        EmptyState.Visibility = Visibility.Collapsed;
        PageTabView.SelectedItem = tabItem;

        node.IsCreationDateVisible = _settings.ShowPageCreationDate;

        editor.ViewModel.CurrentNode = node;
        _ = editor.LoadPageAsync(node.Id);
    }

    private async void TabView_TabCloseRequested(TabView sender, TabViewTabCloseRequestedEventArgs args)
    {
        if (args.Item is not TabViewItem item) return;

        if (item == _settingsTab)
        {
            _settingsTab = null;
            sender.TabItems.Remove(item);
        }
        else if (item.Tag is PageNode node)
        {
            if (_tabs.TryGetValue(node.Id, out var entry) && entry.Editor.ViewModel.HasUnsavedChanges)
                await entry.Editor.ViewModel.SaveAsync();
            _tabs.Remove(node.Id);
            sender.TabItems.Remove(item);
        }

        if (PageTabView.TabItems.Count == 0)
            EmptyState.Visibility = Visibility.Visible;
    }

    private void UpdateTitle((string newTitle, string originalTitle, Guid pageId) args)
    {
        var page = ViewModel.SearchResults
            .Concat(ViewModel.FavoritePages)
            .Concat(ViewModel.RootPages)
            .FirstOrDefault(p => p.Id == args.pageId);
        page?.Title = args.newTitle;
    }

    private void UpdateIconForPage(Guid pageId, string newIcon)
    {
        var node = ViewModel.SearchResults
            .Concat(ViewModel.FavoritePages)
            .Concat(ViewModel.RootPages)
            .FirstOrDefault(p => p.Id == pageId);
        if (node != null) node.Icon = newIcon;
    }

    private void UpdateFavoritesVisibility()
    {
        FavoritesSection.Visibility = _settings.ShowFavoritesSection && ViewModel.FavoritePages.Count > 0
            ? Visibility.Visible
            : Visibility.Collapsed;

        ViewModel.FavoritePages.CollectionChanged += (s, e) =>
        {
            FavoritesSection.Visibility = _settings.ShowFavoritesSection && ViewModel.FavoritePages.Count > 0
                ? Visibility.Visible
                : Visibility.Collapsed;
        };
    }
}
