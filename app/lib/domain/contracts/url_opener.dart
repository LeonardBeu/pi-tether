/// Opens an external URL (browser/OS download). Contract in the domain; impl
/// (`url_launcher`) in `data/update/`.
abstract class UrlOpener {
  /// Opens [url]. Returns `true` if it succeeded, `false` otherwise.
  Future<bool> open(String url);
}
