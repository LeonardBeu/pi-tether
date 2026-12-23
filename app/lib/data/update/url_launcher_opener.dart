import 'package:app/domain/contracts/url_opener.dart';
import 'package:url_launcher/url_launcher.dart';

/// Opens external URLs via `url_launcher` in browser/external-app mode —
/// used by the update notice to download `PiTether.apk` directly. Best-effort:
/// invalid URL or platform without a handler → `false` (the UI already has a
/// fallback).
class UrlLauncherOpener implements UrlOpener {
  const UrlLauncherOpener();

  @override
  Future<bool> open(String url) async {
    final uri = Uri.tryParse(url);
    if (uri == null) return false;
    try {
      return await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      return false;
    }
  }
}
