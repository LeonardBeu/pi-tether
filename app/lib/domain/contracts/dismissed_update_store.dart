/// Persists which update version the user **dismissed** (closed the card).
/// Contract in the domain; impl (secure storage) in `data/update/`. The card
/// doesn't reappear for that version, but comes back when a higher one ships.
abstract class DismissedUpdateStore {
  /// The last dismissed version, or `null` if none.
  Future<String?> dismissedVersion();

  /// Marks [version] as dismissed.
  Future<void> dismiss(String version);
}
