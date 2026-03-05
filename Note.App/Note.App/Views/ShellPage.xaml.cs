using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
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
        Loaded += (sender, args) => _ = ShellPage_Loaded(sender, args);
    }

    private async Task ShellPage_Loaded(object sender, RoutedEventArgs e)
    {
        await ViewModel.InitializeAsync();
        UpdateFavoritesVisibility();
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

    private void PageTree_PageSelected(object sender, PageNode node)
    {
        NavigateToPage(node);
    }

    private void NavigateToPage(PageNode node)
    {
        ViewModel.SelectPage(node);
        EmptyState.Visibility = Visibility.Collapsed;

        if (editorPage == null)
        {
            editorPage = new EditorPage();
            editorPage.ViewModel.OnFavoriteToggle += pageNode => ViewModel.ToggleFavoriteCommand.Execute(pageNode);
            ContentFrame.Content = editorPage;
        }

        _ = editorPage.LoadPageAsync(node.Id);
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
