using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading.Tasks;
using Windows.Foundation;
using Microsoft.UI.Xaml.Data;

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

    public class EmojiCategories(Dictionary<string, string[]> data) : IReadOnlyList<EmojiItem>, ISupportIncrementalLoading
    {
        private int lastLoadedIndex = -1;
        private readonly Dictionary<string, string[]> datas = data;
        private readonly List<EmojiItem> list = new();

        IEnumerator<EmojiItem> IEnumerable<EmojiItem>.GetEnumerator()
        {
            return list.GetEnumerator();
        }

        public IEnumerator GetEnumerator()
        {
            return ((IEnumerable)list).GetEnumerator();
        }

        public int Count => datas.Values.Sum(e => e.Length);

        public EmojiItem this[int index]
        {
            get
            {
                if (index < 0 || index >= list.Count)
                    throw new IndexOutOfRangeException();
                return list[index];
            }
        }

        public IAsyncOperation<LoadMoreItemsResult> LoadMoreItemsAsync(uint count)
        {
            Busy = true;
            if (count == 0) {
                return AsyncInfo.Run(async cancellationToken =>
                {
                    await Task.Yield();
                    Busy = false;
                    return new LoadMoreItemsResult { Count = 0 };
                });
            }

            return AsyncInfo.Run(async cancellationToken =>
            {
                await Task.Yield(); // Ensure asynchronous behavior
                int itemsLoaded = 0;
                while (itemsLoaded < count && lastLoadedIndex < datas.Count - 1)
                {
                    lastLoadedIndex++;
                    var category = datas.ElementAt(lastLoadedIndex);
                    list.Add(new EmojiHeader(category.Key));
                    foreach (string[] row in category.Value.Chunk(Columns))
                    {
                        list.Add(new EmojiRow(row));
                    }
                    itemsLoaded++;
                }
                Busy = false;
                return new LoadMoreItemsResult { Count = (uint)itemsLoaded };
            });
        }

        public bool HasMoreItems => lastLoadedIndex < datas.Count - 1;
        public bool Busy { get; private set; }
    }
}
