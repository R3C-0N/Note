using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Data;
using Microsoft.UI.Xaml.Media;
using Note.App.Controls.EmojiPicker;
using Note.Core.Models;
using Note.Core.Services;
using Note.Core.ViewModels;
using Note.Data.Repositories;

namespace Note.App.Views;

public sealed partial class ShellPage
{
    public ShellViewModel? Vm;
    public ShellViewModel ViewModel => Vm ??= App.Current.Services.GetService<ShellViewModel>()!;
    private readonly Dictionary<Guid, (TabViewItem Tab, EditorPage Editor)> _tabs = new();
    private TabViewItem? _settingsTab;
    private ISettingsService _settings = null!;
    private bool _isSidebarCollapsed;

    public ShellPage()
    {
        InitializeComponent();

        _settings = App.Current.Services.GetService<ISettingsService>()!;

        PageTree.CreateSubPageRequested += (s, node) => ViewModel.CreateSubPageCommand.Execute(node);
        PageTree.CreateSubFolderRequested += (s, node) => ViewModel.CreateSubFolderCommand.Execute(node);
        PageTree.DeleteRequested += async (s, node) => await HandleDeleteAsync(node);
        PageTree.FavoriteToggleRequested += (s, node) => ViewModel.ToggleFavoriteCommand.Execute(node);
        PageTree.IconChangeRequested += PageTree_IconChangeRequested;
        PageTree.PageMoved += (s, args) => ViewModel.MovePageCommand.Execute(args);

        _settings.SettingChanged += OnSettingChanged;

        CollapseStoryboard.Completed += (s, e) =>
        {
            if (!_isSidebarCollapsed) return;
            Sidebar.Visibility = Visibility.Collapsed;
            CollapsedRail.Visibility = Visibility.Visible;
        };

        ViewModel.FavoritePages.CollectionChanged += (s, e) =>
        {
            FavoritesSection.Visibility = _settings.ShowFavoritesSection && ViewModel.FavoritePages.Count > 0
                ? Visibility.Visible
                : Visibility.Collapsed;
        };
        ViewModel.PropertyChanged += (s, e) =>
        {
            if (e.PropertyName == nameof(ViewModel.IsSearching))
                UpdateSearchVisibility();
        };

        Loaded += async (sender, args) => await ShellPage_Loaded(sender, args);
    }

    private async Task ShellPage_Loaded(object sender, RoutedEventArgs e)
    {
        await HandleFirstLaunchAsync();
        await ViewModel.InitializeAsync();
        ApplyAllSettings();
        UpdateFavoritesVisibility();
    }

    private async Task HandleFirstLaunchAsync()
    {
        var pathProvider = App.Current.Services.GetService<IWorkspacePathProvider>();
        if (pathProvider == null) return;

        string? activePath = pathProvider.GetActiveWorkspaceFolderPath();
        bool needsSetup = activePath == null || !Directory.Exists(activePath);

        if (needsSetup)
        {
            await ShowAddWorkspaceDialogAsync();
        }
    }

    private async Task ShowAddWorkspaceDialogAsync()
    {
        var pathProvider = App.Current.Services.GetService<IWorkspacePathProvider>();
        var workspaceRepo = App.Current.Services.GetService<IWorkspaceRepository>();
        if (pathProvider == null || workspaceRepo == null) return;

        nint hwnd = WinRT.Interop.WindowNative.GetWindowHandle(App.Current.MainWindow);

        var dialog = new WorkspacePickerDialog
        {
            XamlRoot = XamlRoot,
            WindowHandle = hwnd
        };

        var result = await dialog.ShowAsync();
        if (result == ContentDialogResult.Primary && dialog.SelectedFolderPath != null)
        {
            if (dialog.IsLoadMode && dialog.ExistingWorkspaceId is Guid existingId)
            {
                await pathProvider.RegisterWorkspaceAsync(existingId, dialog.SelectedFolderPath);
                await pathProvider.SetActiveWorkspaceAsync(existingId);
            }
            else
            {
                var id = Guid.NewGuid();
                await pathProvider.RegisterWorkspaceAsync(id, dialog.SelectedFolderPath);
                await pathProvider.SetActiveWorkspaceAsync(id);

                var workspace = new Note.Data.Models.Workspace
                {
                    Id = id,
                    Name = string.IsNullOrWhiteSpace(dialog.WorkspaceName) ? "My Notes" : dialog.WorkspaceName,
                    Icon = "\uE821",
                    CreatedAt = DateTime.UtcNow,
                    UpdatedAt = DateTime.UtcNow
                };
                await workspaceRepo.AddAsync(workspace);
            }
        }
    }

    private async void WorkspaceSwitcher_WorkspaceSwitched(object sender, Guid workspaceId)
    {
        await ViewModel.InitializeAsync();
        ApplyAllSettings();
        UpdateFavoritesVisibility();
    }

    private async void WorkspaceSwitcher_AddWorkspaceRequested(object sender, EventArgs e)
    {
        await ShowAddWorkspaceDialogAsync();
        await WorkspaceSwitcher.RefreshAsync();
        await ViewModel.InitializeAsync();
        ApplyAllSettings();
        UpdateFavoritesVisibility();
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
        EmojiPickerFlyout.Instance.ShowAt(args.Target, (s, emoji) => ViewModel.UpdateIconCommand.Execute((args.Node, emoji)));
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

    private async void ImportFiles_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            var picker = new Windows.Storage.Pickers.FileOpenPicker();
            picker.FileTypeFilter.Add(".txt");
            picker.FileTypeFilter.Add(".md");
            picker.SuggestedStartLocation = Windows.Storage.Pickers.PickerLocationId.DocumentsLibrary;

            nint hwnd = WinRT.Interop.WindowNative.GetWindowHandle(App.Current.MainWindow);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, hwnd);

            var files = await picker.PickMultipleFilesAsync();
            if (files == null || files.Count == 0) return;

            var imports = new List<(string Title, string Content)>();
            foreach (var file in files)
            {
                string content = await Windows.Storage.FileIO.ReadTextAsync(file);
                string title = System.IO.Path.GetFileNameWithoutExtension(file.Name);
                imports.Add((title, content));
            }

            await ViewModel.ImportPagesCommand.ExecuteAsync(imports);
        }
        catch (Exception ex)
        {
            var dialog = new ContentDialog
            {
                Title = "Import failed",
                Content = $"Could not import files: {ex.Message}",
                CloseButtonText = "OK",
                XamlRoot = XamlRoot
            };
            await dialog.ShowAsync();
        }
    }

    private void SettingsButton_Click(object sender, RoutedEventArgs e)
    {
        OpenSettingsTab();
    }

    private void ToggleSidebar()
    {
        _isSidebarCollapsed = !_isSidebarCollapsed;
        if (_isSidebarCollapsed)
        {
            CollapseStoryboard.Begin();
        }
        else
        {
            CollapsedRail.Visibility = Visibility.Collapsed;
            Sidebar.Visibility = Visibility.Visible;
            ExpandStoryboard.Begin();
        }
    }

    private void WorkspaceSwitcher_CollapseRequested(object? sender, EventArgs e)
    {
        ToggleSidebar();
    }

    private void ExpandSidebarButton_Click(object sender, RoutedEventArgs e)
    {
        ToggleSidebar();
    }

    private void ToggleSidebarAccelerator_Invoked(Microsoft.UI.Xaml.Input.KeyboardAccelerator sender, Microsoft.UI.Xaml.Input.KeyboardAcceleratorInvokedEventArgs args)
    {
        ToggleSidebar();
        args.Handled = true;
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

        UpdateActivePaperCorner();
    }

    private void PageTabView_SelectionChanged(object sender, SelectionChangedEventArgs e)
        => UpdateActivePaperCorner();

    // Squares the visible paper's top-left corner when its tab is first in the strip,
    // so tab and paper fuse; otherwise keeps it rounded.
    private void UpdateActivePaperCorner()
    {
        if (PageTabView.SelectedItem is TabViewItem { Content: EditorPage editor } selected)
            editor.SetIsFirstTab(PageTabView.TabItems.IndexOf(selected) == 0);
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
        else
            UpdateActivePaperCorner(); // indices shifted after removal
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
    }
}
