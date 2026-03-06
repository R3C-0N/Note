namespace Note.Data.Models;

public class Page
{
    public Guid Id { get; set; }
    public string Title { get; set; } = string.Empty;
    public string Content { get; set; } = string.Empty;
    public string Icon { get; set; } = "\uE8A5"; // Default document icon

    // Hierarchy (self-referential)
    public Guid? ParentId { get; set; }
    public Page? Parent { get; set; }
    public ICollection<Page> Children { get; set; } = new List<Page>();

    public Guid WorkspaceId { get; set; }
    public Workspace? Workspace { get; set; }

    public int SortOrder { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
    public bool IsFavorite { get; set; }
    public bool IsFolder { get; set; }
}
