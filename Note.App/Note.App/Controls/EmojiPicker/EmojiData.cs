using Microsoft.UI.Xaml.Data;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Collections.Specialized;
using System.Linq;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading.Tasks;
using Windows.Foundation;

namespace Note.App.Controls.EmojiPicker;

public static class EmojiData
{
    private static readonly string[] frequent =
        ["📁", "📄", "📝", "✅", "⭐", "🔥", "💡", "🎯", "📌", "🔖", "📊", "📈", "💼", "🔑", "❤️", "🎉",
         "🗒️", "📋", "🔐", "🔮", "🏷️", "💬", "🗓️", "⏰", "🧠", "💰", "🔗", "🗂️", "🧪", "🔬", "🛠️", "🔄"];

    private static readonly string[] people =
        ["😀", "😎", "🤔", "🙌", "👍", "💪", "🫂", "🤝", "😊", "😄", "🤩", "😍", "🥳", "😅", "🤣", "😂",
         "😇", "🥹", "😤", "😭", "😱", "🤯", "🥸", "😴", "🤗", "🫡", "🤫", "🙃", "😬", "🫠", "👻", "🤖"];

    private static readonly string[] animals =
        ["🐶", "🐱", "🦊", "🐻", "🐼", "🐨", "🦁", "🐯", "🐸", "🐝", "🦉", "🐺", "🦄", "🐲", "🦕", "🐙",
         "🐠", "🐦", "🦩", "🦚", "🦜", "🐧", "🦆", "🦢", "🐊", "🐢", "🦎", "🐍", "🦓", "🦒", "🐘", "🦏"];

    private static readonly string[] objects =
        ["📱", "💻", "🖥️", "⌨️", "📷", "🎵", "🎮", "🔧", "⚙️", "🔍", "🕯️", "🔋", "📡", "🗑️", "📦", "🔒",
         "🖨️", "🖱️", "💾", "📀", "📻", "📺", "🎙️", "🔭", "🔦", "🪄", "🧲", "🔩", "🪛", "🧰", "🪝", "🪞"];

    private static readonly string[] nature =
        ["🌿", "🌸", "🌊", "☀️", "🌙", "🌈", "🌱", "🌳", "🍀", "🦋", "🐬", "🦅", "🌺", "🌻", "🍂", "❄️",
         "🌵", "🎋", "🍁", "🌾", "🌴", "🍄", "🐚", "🌒", "💨", "⚡", "🌪️", "🌋", "🐋", "🦈", "🌠", "🌌"];

    private static readonly string[] activities =
        ["✏️", "📚", "🎓", "🎸", "🎨", "⚽", "🧩", "🎲", "🎭", "🎤", "🎯", "🎪", "🏆", "🎗️", "🎀", "🎁",
         "🏋️", "🧘", "🚴", "🏊", "🎻", "🎹", "🎺", "🏸", "🎾", "🥊", "🎿", "🏹", "🪁", "🎣", "🧗", "🥋"];

    private static readonly string[] food =
        ["🍎", "🍕", "🍔", "🍜", "🍣", "☕", "🍰", "🥗", "🍇", "🥑", "🍳", "🍫", "🍩", "🥐", "🫐", "🍓",
         "🍦", "🌮", "🥪", "🍱", "🍤", "🧁", "🥤", "🍺", "🥞", "🌽", "🥕", "🧄", "🍑", "🥝", "🍋", "🫒"];

    private static readonly string[] travel =
        ["✈️", "🚀", "🌍", "🗺️", "🏔️", "🏖️", "🚂", "⛵", "🏠", "🏙️", "🗼", "🏛️", "🚁", "🚗", "🛳️", "🏕️",
         "🏰", "🗽", "⛩️", "🎡", "🛺", "🚲", "🏍️", "🛤️", "🌉", "🌃", "🌄", "🌅", "🗻", "🏜️", "🏝️", "🚞"];

    private static readonly string[] symbols =
        ["❤️", "⭐", "✅", "❌", "⚠️", "🔴", "🟡", "🟢", "🔵", "💜", "🔔", "📢", "✨", "🎉", "💎", "🏅",
         "🧡", "💛", "💚", "💙", "🖤", "🤍", "🔶", "🔷", "🔸", "🔹", "♾️", "♻️", "🔁", "⬆️", "⬇️", "🔃"];

    private const int Columns = 8;
    public static EmojiCategories? Categories
    {
        get
        {
            if (field is not null) return field;
            var list = new List<EmojiItem>();
            var categories = new Dictionary<string, string[]>()
            {
                ["Frequent"] = frequent,
                ["People"] = people,
                ["Animals"] = animals,
                ["Objects"] = objects,
                ["Nature"] = nature,
                ["Activities"] = activities,
                ["Food & Drink"] = food,
                ["Travel & Places"] = travel,
                ["Symbols"] = symbols
            };
            return field ??= new(categories);
        }
    }

    public class EmojiCategories : ObservableCollection<EmojiItem>, ISupportIncrementalLoading
    {
        private int lastLoadedIndex = -1;
        private readonly Dictionary<string, string[]> datas;
        //private readonly ObservableCollection<EmojiItem> list = new();

        public EmojiCategories(Dictionary<string, string[]> data)
        {
            datas = data;
            _ = LoadMoreItemsAsync(3);
        }

        // Fully synchronous: AsyncInfo.Run + await Task.Yield() previously hopped
        // off the UI thread, mutating the ObservableCollection from the thread pool
        // and corrupting ItemsRepeater's binding state — the cause of the CFG
        // indirect-call-guard violation during scroll-triggered loads. The data
        // is in-memory and microseconds to build; doing it synchronously and
        // returning a pre-completed IAsyncOperation keeps the public API the same
        // while eliminating the thread hop entirely.
        public IAsyncOperation<LoadMoreItemsResult> LoadMoreItemsAsync(uint count)
        {
            Busy = true;
            int itemsLoaded = 0;
            while (itemsLoaded < count && lastLoadedIndex < datas.Count - 1)
            {
                lastLoadedIndex++;
                var category = datas.ElementAt(lastLoadedIndex);
                Add(new EmojiHeader(category.Key));
                foreach (string[] row in category.Value.Chunk(Columns))
                    Add(new EmojiRow(row));
                itemsLoaded++;
            }
            Busy = false;
            return Task.FromResult(new LoadMoreItemsResult { Count = (uint)itemsLoaded }).AsAsyncOperation();
        }

        public bool HasMoreItems => lastLoadedIndex < datas.Count - 1;
        public bool Busy { get; private set; }
    }
}
