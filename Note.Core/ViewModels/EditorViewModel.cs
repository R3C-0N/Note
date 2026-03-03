using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using Note.Core.Services;
using Note.Data.Models;

namespace Note.Core.ViewModels;

public partial class EditorViewModel(IPageService pageService, IMarkdownService markdownService) : ObservableObject
{
    [ObservableProperty]
    private Page? currentPage;

    [ObservableProperty]
    private string title = string.Empty;

    [ObservableProperty]
    private string content = string.Empty;

    [ObservableProperty]
    private string renderedContent = string.Empty;

    [ObservableProperty]
    private bool isRawMode;

    [ObservableProperty]
    private bool hasUnsavedChanges;

    [ObservableProperty]
    private bool isLoading;

    private string originalContent = string.Empty;
    private string originalTitle = string.Empty;

    public async Task LoadPageAsync(Guid pageId)
    {
        IsLoading = true;

        try
        {
            // Save any unsaved changes before loading new page
            if (HasUnsavedChanges)
            {
                await SaveAsync();
            }

            CurrentPage = await pageService.GetPageAsync(pageId);
            if (CurrentPage != null)
            {
                Title = CurrentPage.Title;
                Content = CurrentPage.Content;
                originalTitle = CurrentPage.Title;
                originalContent = CurrentPage.Content;
                HasUnsavedChanges = false;
                UpdateRenderedContent();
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
        RenderedContent = string.Empty;
        HasUnsavedChanges = false;
        IsRawMode = false;
    }

    partial void OnContentChanged(string value)
    {
        HasUnsavedChanges = value != originalContent || Title != originalTitle;
        if (!IsRawMode)
        {
            UpdateRenderedContent();
        }
    }

    partial void OnTitleChanged(string value)
    {
        HasUnsavedChanges = Content != originalContent || value != originalTitle;
    }

    partial void OnIsRawModeChanged(bool value)
    {
        if (!value)
        {
            // Switching from Raw to Preview - auto-save
            _ = SaveAsync();
            UpdateRenderedContent();
        }
    }

    private void UpdateRenderedContent()
    {
        RenderedContent = markdownService.ToHtml(Content);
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
        {
            await pageService.UpdatePageTitleAsync(CurrentPage.Id, Title);
            CurrentPage.Title = Title;
            originalTitle = Title;
        }

        if (Content != originalContent)
        {
            await pageService.UpdatePageContentAsync(CurrentPage.Id, Content);
            CurrentPage.Content = Content;
            originalContent = Content;
        }

        HasUnsavedChanges = false;
    }
}
