using System;
using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;

namespace Note.Core.Models;

/// <summary>
/// Represents a page node in the tree view hierarchy.
/// </summary>
public partial class PageNode : ObservableObject
{
    [ObservableProperty]
    private Guid id;

    [ObservableProperty]
    private string title = string.Empty;

    [ObservableProperty]
    private string icon = "\uE8A5";

    [ObservableProperty]
    private bool isFavorite;

    [ObservableProperty]
    private bool isFolder;

    [ObservableProperty]
    private bool isExpanded;

    [ObservableProperty]
    private bool isSelected;

    [ObservableProperty]
    private Guid? parentId;

    [ObservableProperty]
    private DateTime createdAt;

    [ObservableProperty]
    private bool isCreationDateVisible;

    public string CreatedAtFormatted => CreatedAt == default ? "" : CreatedAt.ToString("MMM d, yyyy");

    partial void OnCreatedAtChanged(DateTime value) => OnPropertyChanged(nameof(CreatedAtFormatted));

    public ObservableCollection<PageNode> Children { get; } = new();
}
