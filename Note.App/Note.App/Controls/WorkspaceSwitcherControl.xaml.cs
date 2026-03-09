using Microsoft.Extensions.DependencyInjection;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Note.Core.Services;
using Note.Data.Repositories;
using System;
using System.Threading.Tasks;

namespace Note.App.Controls;

public sealed partial class WorkspaceSwitcherControl : UserControl
{
    private IWorkspacePathProvider? _pathProvider;
    private IWorkspaceRepository? _workspaceRepository;

    public event EventHandler<Guid>? WorkspaceSwitched;
    public event EventHandler? AddWorkspaceRequested;

    public WorkspaceSwitcherControl()
    {
        InitializeComponent();
        Loaded += OnLoaded;
    }

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        _pathProvider = App.Current.Services.GetService<IWorkspacePathProvider>();
        _workspaceRepository = App.Current.Services.GetService<IWorkspaceRepository>();

        if (_pathProvider != null)
            _pathProvider.ActiveWorkspaceChanged += OnActiveWorkspaceChanged;

        await RefreshAsync();
    }

    private async void OnActiveWorkspaceChanged(object? sender, Guid id)
    {
        DispatcherQueue.TryEnqueue(async () => await RefreshAsync());
    }

    public async Task RefreshAsync()
    {
        if (_pathProvider == null || _workspaceRepository == null) return;

        var activeId = _pathProvider.GetActiveWorkspaceId();
        if (activeId != null)
        {
            var ws = await _workspaceRepository.GetByIdAsync(activeId.Value);
            if (ws != null)
            {
                WorkspaceNameBlock.Text = ws.Name;
                WorkspaceIcon.Glyph = ws.Icon;
            }
        }
        else
        {
            WorkspaceNameBlock.Text = "No workspace";
            WorkspaceIcon.Glyph = "\uE821";
        }

        // Rebuild flyout items
        WorkspaceFlyout.Items.Clear();

        var allPaths = _pathProvider.GetAllWorkspacePaths();
        foreach (var (id, folderPath) in allPaths)
        {
            var ws = await _workspaceRepository.GetByIdAsync(id);
            string name = ws?.Name ?? System.IO.Path.GetFileName(folderPath);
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

        if (allPaths.Count > 0)
            WorkspaceFlyout.Items.Add(new MenuFlyoutSeparator());

        var addItem = new MenuFlyoutItem { Text = "Add Workspace…", Icon = new FontIcon { Glyph = "\uE710" } };
        addItem.Click += (s, e) => AddWorkspaceRequested?.Invoke(this, EventArgs.Empty);
        WorkspaceFlyout.Items.Add(addItem);
    }
}
