using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
namespace Note.App.Controls.EmojiPicker;

public class EmojiTemplateSelector : DataTemplateSelector
{
    public DataTemplate? HeaderTemplate { get; set; }
    public DataTemplate? RowTemplate { get; set; }

    protected override DataTemplate SelectTemplateCore(object item) =>
        item is EmojiHeader ? HeaderTemplate! : RowTemplate!;
}