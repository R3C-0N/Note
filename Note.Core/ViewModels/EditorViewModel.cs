using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using Note.Core.Models;
using Note.Core.Services;
using Note.Data.Models;

namespace Note.Core.ViewModels;

public partial class EditorViewModel(IPageService pageService) : ObservableObject
{
    [ObservableProperty]
    private Page? currentPage;

    [ObservableProperty]
    private string title = string.Empty;

    [ObservableProperty]
    private string content = string.Empty;

    [ObservableProperty]
    private bool isRawMode;

    [ObservableProperty]
    private bool hasUnsavedChanges;

    [ObservableProperty]
    private bool isLoading;

    [ObservableProperty]
    private bool isFavorite;

    [ObservableProperty]
    private string icon = "\uE8A5";

    public Guid Id { get; set; }

    public PageNode? CurrentNode { get; set; }
    public event Action<PageNode>? OnFavoriteToggle;
    public event Action<(string newTitle, string originalTitle, Guid pageId)>? OnTitleChange;
    public event Action<string>? OnIconChange;

    private string originalContent = string.Empty;
    private string originalTitle = string.Empty;

    public async Task LoadPageAsync(Guid pageId)
    {
        IsLoading = true;

        try
        {
            // Save any unsaved changes before loading new page
            if (HasUnsavedChanges)
                await SaveAsync();

            IsFavorite = CurrentNode?.IsFavorite ?? false;
            CurrentPage = await pageService.GetPageAsync(pageId);
            if (CurrentPage != null)
            {
                Title = CurrentPage.Title;
                Content = CurrentPage.Content;
                Icon = CurrentPage.Icon;
                originalTitle = CurrentPage.Title;
                originalContent = CurrentPage.Content;
                Id = CurrentPage.Id;
                HasUnsavedChanges = false;
            }
        }
        finally
        {
            IsLoading = false;
        }
    }

    public void UnloadPage()
    {
        CurrentPage = null;
        Title = string.Empty;
        Content = string.Empty;
        HasUnsavedChanges = false;
        IsRawMode = false;
    }

    partial void OnContentChanged(string value)
    {
        HasUnsavedChanges = value != originalContent || Title != originalTitle;
    }

    partial void OnTitleChanged(string value)
    {
        HasUnsavedChanges = Content != originalContent || value != originalTitle;
        if (CurrentPage?.Id == Id)
            _ = UpdateTitle();
    }

    partial void OnIsRawModeChanged(bool value)
    {
        if (value)
        {

        } else
        {

        }
    }

    [RelayCommand]
    private async Task UpdateIconAsync(string icon)
    {
        if (CurrentPage == null || CurrentNode == null) return;
        await pageService.UpdateIconAsync(CurrentPage.Id, icon);
        Icon = icon;
        CurrentPage.Icon = icon;
        CurrentNode.Icon = icon;
        OnIconChange?.Invoke(icon);
    }

    [RelayCommand]
    private void ToggleFavorite()
    {
        if (CurrentNode == null) return;
        IsFavorite = !IsFavorite;
        OnFavoriteToggle?.Invoke(CurrentNode);
    }

    [RelayCommand]
    private void ToggleMode()
    {
        IsRawMode = !IsRawMode;
    }

    [RelayCommand]
    public async Task SaveAsync()
    {
        if (CurrentPage == null || !HasUnsavedChanges) return;

        if (Title != originalTitle)
            await UpdateTitle();

        if (Content != originalContent)
        {
            await pageService.UpdatePageContentAsync(CurrentPage.Id, Content);
            CurrentPage.Content = Content;
            originalContent = Content;
        }

        HasUnsavedChanges = false;
    }

    private async Task UpdateTitle()
    {
        if (CurrentPage == null || !HasUnsavedChanges) return;
        await pageService.UpdatePageTitleAsync(CurrentPage.Id, Title);
        CurrentPage.Title = Title;
        OnTitleChange?.Invoke((Title, originalTitle, CurrentPage.Id));
        originalTitle = Title;
        if (CurrentNode != null) CurrentNode.Title = Title;
    }
}
