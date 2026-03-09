namespace Note.FileSystem.Frontmatter;

public static class FrontmatterParser
{
    public static (Dictionary<string, string> Meta, string Body) Parse(string fileContent)
    {
        var meta = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        if (!fileContent.StartsWith("---"))
            return (meta, fileContent);

        var lines = fileContent.Split('\n');
        int endLine = -1;
        for (int i = 1; i < lines.Length; i++)
        {
            if (lines[i].TrimEnd() == "---")
            {
                endLine = i;
                break;
            }
            int colonIdx = lines[i].IndexOf(':');
            if (colonIdx > 0)
            {
                string key = lines[i][..colonIdx].Trim();
                string value = lines[i][(colonIdx + 1)..].Trim();
                meta[key] = value;
            }
        }

        string body = endLine >= 0
            ? string.Join('\n', lines[(endLine + 1)..]).TrimStart('\n', '\r')
            : fileContent;

        return (meta, body);
    }

    public static string Serialize(Dictionary<string, string> meta, string body)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("---");
        foreach (var (key, value) in meta)
            sb.AppendLine($"{key}: {value}");
        sb.AppendLine("---");
        sb.AppendLine();
        sb.Append(body);
        return sb.ToString();
    }
}
