using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System;
using Windows.Storage.Pickers;

namespace Note.App.Views;

public sealed partial class WorkspacePickerDialog : ContentDialog
{
    public string? SelectedFolderPath { get; private set; }
    public string WorkspaceName => WorkspaceNameBox.Text.Trim();

    /// <summary>
    /// Must be set before calling ShowAsync so the FolderPicker can be associated with a window.
    /// </summary>
    public nint WindowHandle { get; set; }

    public WorkspacePickerDialog()
    {
        InitializeComponent();
        PrimaryButtonClick += OnPrimaryButtonClick;
    }

    private void OnPrimaryButtonClick(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        if (string.IsNullOrWhiteSpace(SelectedFolderPath))
            SelectedFolderPath = FolderPathBox.Text?.Trim();

        if (string.IsNullOrWhiteSpace(SelectedFolderPath) || !System.IO.Directory.Exists(SelectedFolderPath))
        {
            args.Cancel = true;
            return;
        }
        if (string.IsNullOrWhiteSpace(WorkspaceNameBox.Text))
            WorkspaceNameBox.Text = "My Notes";
    }

    private async void Browse_Click(object sender, RoutedEventArgs e)
    {
        var picker = new FolderPicker();
        picker.SuggestedStartLocation = PickerLocationId.DocumentsLibrary;
        picker.FileTypeFilter.Add("*");

        WinRT.Interop.InitializeWithWindow.Initialize(picker, WindowHandle);

        var folder = await picker.PickSingleFolderAsync();
        if (folder != null)
        {
            SelectedFolderPath = folder.Path;
            FolderPathBox.Text = folder.Path;
            if (string.IsNullOrWhiteSpace(WorkspaceNameBox.Text))
                WorkspaceNameBox.Text = folder.DisplayName;
        }
    }
}
