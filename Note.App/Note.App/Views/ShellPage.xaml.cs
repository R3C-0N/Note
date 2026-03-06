using System;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Note.App.Controls;
using Note.Core.Models;
using Note.Core.ViewModels;

namespace Note.App.Views;

public sealed partial class ShellPage
{
    public ShellViewModel? Vm;
    public ShellViewModel ViewModel => Vm ??= App.Current.Services.GetService<ShellViewModel>()!;
    private EditorPage? editorPage;

    public ShellPage()
    {
        InitializeComponent();

        PageTree.CreateSubPageRequested += (s, node) => ViewModel.CreateSubPageCommand.Execute(node);
        PageTree.CreateSubFolderRequested += (s, node) => ViewModel.CreateSubFolderCommand.Execute(node);
        PageTree.DeleteRequested += (s, node) => ViewModel.DeletePageCommand.Execute(node);
        PageTree.FavoriteToggleRequested += (s, node) => ViewModel.ToggleFavoriteCommand.Execute(node);
        PageTree.IconChangeRequested += PageTree_IconChangeRequested;

        Loaded += (sender, args) => _ = ShellPage_Loaded(sender, args);
    }

    private async Task ShellPage_Loaded(object sender, RoutedEventArgs e)
    {
        await ViewModel.InitializeAsync();
        UpdateFavoritesVisibility();
        ViewModel.PropertyChanged += (s, e) =>
        {
            if (e.PropertyName == nameof(ViewModel.IsSearching))
            {
                UpdateSearchVisibility();
            }
        };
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

    private void NavigateToPage(PageNode node)
    {
        ViewModel.SelectPage(node);
        EmptyState.Visibility = Visibility.Collapsed;

        if (editorPage == null)
        {
            editorPage = new EditorPage();
            editorPage.ViewModel.OnTitleChange += UpdateTitle;
            editorPage.ViewModel.OnFavoriteToggle += pageNode => ViewModel.ToggleFavoriteCommand.Execute(pageNode);
            editorPage.ViewModel.OnIconChange += UpdateIcon;
            ContentFrame.Content = editorPage;
        }

        editorPage.ViewModel.CurrentNode = node;
        _ = editorPage.LoadPageAsync(node.Id);
    }

    private void UpdateTitle((string newTitle, string originalTitle, Guid pageId) args)
    {
        var page = ViewModel.SearchResults
                                                  .Concat(ViewModel.FavoritePages)
                                                  .Concat(ViewModel.RootPages)
                                                  .FirstOrDefault(p => p.Id == args.pageId);
        page?.Title = args.newTitle;
    }

    private void UpdateIcon(string newIcon)
    {
        if (editorPage?.ViewModel.CurrentNode is not { } node) return;
        var favNode = ViewModel.SearchResults
            .Concat(ViewModel.FavoritePages)
            .Concat(ViewModel.RootPages)
            .FirstOrDefault(p => p.Id == node.Id);
        favNode?.Icon = newIcon;
    }

    private void UpdateFavoritesVisibility()
    {
        FavoritesSection.Visibility = ViewModel.FavoritePages.Count > 0
            ? Visibility.Visible
            : Visibility.Collapsed;

        ViewModel.FavoritePages.CollectionChanged += (s, e) =>
        {
            FavoritesSection.Visibility = ViewModel.FavoritePages.Count > 0
                ? Visibility.Visible
                : Visibility.Collapsed;
        };
    }
}
