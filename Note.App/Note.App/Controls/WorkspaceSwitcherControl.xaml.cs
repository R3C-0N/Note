using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Note.Core.Services;
using Note.Data.Repositories;
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Note.App.Controls;

public sealed partial class WorkspaceSwitcherControl : UserControl
{
    private IWorkspacePathProvider? _pathProvider;
    private IWorkspaceRepository? _workspaceRepository;

    public event EventHandler<Guid>? WorkspaceSwitched;
    public event EventHandler? AddWorkspaceRequested;
    public event EventHandler? CollapseRequested;

    public WorkspaceSwitcherControl()
    {
        InitializeComponent();
        Loaded += OnLoaded;
    }

    private void CollapseButton_Click(object sender, RoutedEventArgs e)
        => CollapseRequested?.Invoke(this, EventArgs.Empty);

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        _pathProvider = App.Current.Services.GetService<IWorkspacePathProvider>();
        _workspaceRepository = App.Current.Services.GetService<IWorkspaceRepository>();

        if (_pathProvider != null)
            _pathProvider.ActiveWorkspaceChanged += OnActiveWorkspaceChanged;

        await RefreshAsync();
    }

    private void OnActiveWorkspaceChanged(object? sender, Guid id)
    {
        DispatcherQueue.TryEnqueue(async () => await RefreshAsync());
    }

    public async Task RefreshAsync()
    {
        if (_pathProvider == null || _workspaceRepository == null) return;

        var activeId = _pathProvider.GetActiveWorkspaceId();

        string? activeName = null;
        string? activeIcon = null;
        if (activeId != null)
        {
            var activeWs = await _workspaceRepository.GetByIdAsync(activeId.Value);
            if (activeWs != null)
            {
                activeName = activeWs.Name;
                activeIcon = activeWs.Icon;
            }
        }

        var allPaths = _pathProvider.GetAllWorkspacePaths();
        var resolved = new List<(Guid Id, string Name)>(allPaths.Count);
        foreach (var (id, folderPath) in allPaths)
        {
            var ws = await _workspaceRepository.GetByIdAsync(id);
            string name = ws?.Name ?? System.IO.Path.GetFileName(folderPath);
            resolved.Add((id, name));
        }

        // All awaits done — mutate UI atomically so concurrent RefreshAsync calls
        // can't interleave between Clear() and the final Add and produce duplicates.
        if (activeName != null)
        {
            WorkspaceNameBlock.Text = activeName;
            WorkspaceIcon.Glyph = activeIcon ?? "\uE821";
        }
        else
        {
            WorkspaceNameBlock.Text = "No workspace";
            WorkspaceIcon.Glyph = "\uE821";
        }

        WorkspaceFlyout.Items.Clear();

        foreach (var (id, name) in resolved)
        {
            bool isActive = id == activeId;
            var item = new MenuFlyoutItem
            {
                Text = name,
                Icon = isActive ? new FontIcon { Glyph = "\uE73E" } : null,
                Tag = id
            };
            var capturedId = id;
            item.Click += async (s, e) =>
            {
                if (_pathProvider != null)
                    await _pathProvider.SetActiveWorkspaceAsync(capturedId);
                WorkspaceSwitched?.Invoke(this, capturedId);
            };
            WorkspaceFlyout.Items.Add(item);
        }

        if (resolved.Count > 0)
            WorkspaceFlyout.Items.Add(new MenuFlyoutSeparator());

        var addItem = new MenuFlyoutItem { Text = "Add Workspace…", Icon = new FontIcon { Glyph = "\uE710" } };
        addItem.Click += (s, e) => AddWorkspaceRequested?.Invoke(this, EventArgs.Empty);
        WorkspaceFlyout.Items.Add(addItem);
    }
}
