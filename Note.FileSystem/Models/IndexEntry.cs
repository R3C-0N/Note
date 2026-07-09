using System.Text.Json.Serialization;

namespace Note.FileSystem.Models;

public class IndexEntry
{
    [JsonPropertyName("id")]
    public Guid Id { get; set; }

    [JsonPropertyName("relativePath")]
    public string RelativePath { get; set; } = string.Empty;

    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    [JsonPropertyName("contentSnippet")]
    public string ContentSnippet { get; set; } = string.Empty;
}
