using System.Collections.Generic;

namespace Note.App.Controls.EmojiPicker;

public class EmojiCategory
{
    public string Name { get; init; } = string.Empty;
    public string[] Emojis { get; init; } = [];
}

public abstract record EmojiItem;
public record EmojiHeader(string Name) : EmojiItem;
public record EmojiRow(IReadOnlyList<string> Emojis) : EmojiItem;
