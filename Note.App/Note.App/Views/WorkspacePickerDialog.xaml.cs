using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Note.FileSystem.Models;
using System;
using System.IO;
using System.Text.Json;
using Windows.Storage.Pickers;

namespace Note.App.Views;

public sealed partial class WorkspacePickerDialog : ContentDialog
{
    public string? SelectedFolderPath { get; private set; }
    public string WorkspaceName => WorkspaceNameBox.Text.Trim();

    public bool IsLoadMode { get; private set; }
    public Guid? ExistingWorkspaceId { get; private set; }
    public string? ExistingWorkspaceName { get; private set; }
    public string? ExistingWorkspaceIcon { get; private set; }
    public DateTime? ExistingCreatedAt { get; private set; }
    public DateTime? ExistingUpdatedAt { get; private set; }

    /// <summary>
    /// Must be set before calling ShowAsync so the FolderPicker can be associated with a window.
    /// </summary>
    public nint WindowHandle { get; set; }

    public WorkspacePickerDialog()
    {
        InitializeComponent();
        PrimaryButtonText = "Create";
        PrimaryButtonClick += OnPrimaryButtonClick;
    }

    private void OnPrimaryButtonClick(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        if (string.IsNullOrWhiteSpace(SelectedFolderPath))
            SelectedFolderPath = FolderPathBox.Text?.Trim();

        if (string.IsNullOrWhiteSpace(SelectedFolderPath) || !Directory.Exists(SelectedFolderPath))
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
            if (!IsLoadMode && string.IsNullOrWhiteSpace(WorkspaceNameBox.Text))
                WorkspaceNameBox.Text = folder.DisplayName;
        }
    }

    private void FolderPathBox_TextChanged(object sender, TextChangedEventArgs e)
    {
        SelectedFolderPath = FolderPathBox.Text?.Trim();
        EvaluateFolder(SelectedFolderPath);
    }

    private void EvaluateFolder(string? path)
    {
        WorkspaceJson? existing = null;
        if (!string.IsNullOrWhiteSpace(path) && Directory.Exists(path))
        {
            string wsJsonPath = Path.Combine(path, ".note", "workspace.json");
            if (File.Exists(wsJsonPath))
            {
                try
                {
                    string json = File.ReadAllText(wsJsonPath);
                    var parsed = JsonSerializer.Deserialize<WorkspaceJson>(json);
                    if (parsed != null && parsed.Id != Guid.Empty)
                        existing = parsed;
                }
                catch
                {
                    // Malformed workspace.json → fall through to Create mode.
                }
            }
        }

        if (existing != null)
        {
            IsLoadMode = true;
            ExistingWorkspaceId = existing.Id;
            ExistingWorkspaceName = existing.Name;
            ExistingWorkspaceIcon = existing.Icon;
            ExistingCreatedAt = existing.CreatedAt;
            ExistingUpdatedAt = existing.UpdatedAt;

            PrimaryButtonText = "Load";
            WorkspaceNameBox.Text = existing.Name;
            WorkspaceNameBox.IsReadOnly = true;
            LoadStatusText.Visibility = Visibility.Visible;
        }
        else
        {
            bool wasLoadMode = IsLoadMode;
            IsLoadMode = false;
            ExistingWorkspaceId = null;
            ExistingWorkspaceName = null;
            ExistingWorkspaceIcon = null;
            ExistingCreatedAt = null;
            ExistingUpdatedAt = null;

            PrimaryButtonText = "Create";
            WorkspaceNameBox.IsReadOnly = false;
            LoadStatusText.Visibility = Visibility.Collapsed;
            if (wasLoadMode)
                WorkspaceNameBox.Text = string.Empty;
        }
    }
}
