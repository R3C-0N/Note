namespace Note.FileSystem.Helpers;

public static class FileNameHelper
{
    private static readonly char[] InvalidChars = ['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

    public static string TitleToFileName(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) return "Untitled.md";
        string sanitized = string.Concat(title.Select(c => InvalidChars.Contains(c) ? '_' : c)).Trim();
        if (string.IsNullOrWhiteSpace(sanitized)) sanitized = "Untitled";
        return sanitized + ".md";
    }

    public static string FileNameToTitle(string fileName)
    {
        return Path.GetFileNameWithoutExtension(fileName);
    }

    public static string TitleToFolderName(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) return "New Folder";
        string sanitized = string.Concat(title.Select(c => InvalidChars.Contains(c) ? '_' : c)).Trim();
        return string.IsNullOrWhiteSpace(sanitized) ? "New Folder" : sanitized;
    }

    public static string MakeUnique(string name, ISet<string> existingNames)
    {
        if (!existingNames.Contains(name)) return name;
        string ext = Path.GetExtension(name);
        string baseName = Path.GetFileNameWithoutExtension(name);
        int counter = 2;
        string candidate;
        do
        {
            candidate = string.IsNullOrEmpty(ext) ? $"{baseName} ({counter})" : $"{baseName} ({counter}){ext}";
            counter++;
        } while (existingNames.Contains(candidate));
        return candidate;
    }
}
