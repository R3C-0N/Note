using Xunit;

namespace Note.UITests;

[CollectionDefinition("UI")]
public class UICollection : ICollectionFixture<AppFixture>
{
    // Marker class — xUnit shares one AppFixture across every test in the "UI" collection,
    // so the app launches once for the whole run.
}
