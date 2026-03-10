using System.Collections.Generic;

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

    public static IReadOnlyList<EmojiCategory> Categories { get; } =
    [
        new() { Name = "Frequent", Emojis = frequent },
        new() { Name = "People", Emojis = people },
        new() { Name = "Animals", Emojis = animals },
        new() { Name = "Objects", Emojis = objects },
        new() { Name = "Nature", Emojis = nature },
        new() { Name = "Activities", Emojis = activities },
        new() { Name = "Food", Emojis = food },
        new() { Name = "Travel", Emojis = travel },
        new() { Name = "Symbols", Emojis = symbols },
    ];
}
