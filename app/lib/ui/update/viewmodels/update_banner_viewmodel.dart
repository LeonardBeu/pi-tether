import 'package:app/domain/contracts/dismissed_update_store.dart';
import 'package:app/domain/contracts/update_checker.dart';
import 'package:app/domain/contracts/url_opener.dart';
import 'package:app/domain/value_objects/semver.dart';
import 'package:app/ui/core/viewmodel/viewmodel.dart';
import 'package:app/ui/update/states/update_banner_state.dart';

/// In-app update notice, **Android-only** (plan 44, step 3 — mirror of
/// step 7 of Cockpit plan 43). [check] (fired on Home mount,
/// = startup) queries the manifest; if there is a version **greater** than the current one and
/// **not dismissed**, it emits [UpdateBannerVisible]. Everything is best-effort:
/// failures are silent.
///
/// The platform gate lives here via [enabled] (injected as
/// `Platform.isAndroid` at boot) — this keeps the "nothing on iOS" rule
/// testable without depending on the host where `flutter test` runs.
class UpdateBannerViewModel extends ViewModel<UpdateBannerState> {
  UpdateBannerViewModel(
    this._checker,
    this._dismissed,
    this._opener, {
    required this.currentVersion,
    required this.enabled,
    this.platform = 'android',
    this.format = 'apk',
    this.arch = 'universal',
    this.fallbackUrl = _kFallbackUrl,
  }) : super(const UpdateBannerHidden());

  final UpdateChecker _checker;
  final DismissedUpdateStore _dismissed;
  final UrlOpener _opener;

  /// Version of the running app (from `package_info`, injected at boot).
  final String currentVersion;

  /// `true` only on Android — on iOS the app updates through the App Store, so the
  /// notice never appears.
  final bool enabled;

  /// Coordenadas do artefato a baixar (Android = apk universal).
  final String platform;
  final String format;
  final String arch;

  /// Site download page — fallback when there is no compatible artifact.
  final String fallbackUrl;

  static const String _kFallbackUrl =
      'https://pi-tether.jacobmoura.work/download';

  bool _checked = false;
  bool _disposed = false;

  /// Queries the manifest and decides whether the card should appear. Silent on
  /// failure. Idempotent per instance (re-mount creates a new instance and
  /// re-queries; the same instance queries only once).
  Future<void> check() async {
    if (!enabled) return; // iOS / non-Android → never shows.
    if (_checked) return;
    _checked = true;

    final latest = await _checker.fetchLatest();
    if (_disposed) return;
    if (latest == null) return; // no network/manifest/invalid → nothing.
    if (!isNewerVersion(latest.version, currentVersion)) {
      return; // equal/lower → nothing.
    }

    final dismissed = await _dismissed.dismissedVersion();
    if (_disposed) return;
    if (dismissed == latest.version) return; // dismissed → nothing.

    emit(UpdateBannerVisible(latest));
  }

  /// Closes the card and persists the version as dismissed — it does not reappear for that
  /// version (comes back on a greater one).
  Future<void> dismiss() async {
    final current = state;
    if (current is! UpdateBannerVisible) return;
    final version = current.info.version;
    emit(const UpdateBannerHidden());
    await _dismissed.dismiss(version);
  }

  /// Downloads the Android APK (opens the URL in the browser → direct download). No
  /// compatible artifact in the manifest → opens the site download page.
  Future<void> download() async {
    final current = state;
    if (current is! UpdateBannerVisible) return;
    final artifact = current.info.artifactFor(
      platform: platform,
      format: format,
      arch: arch,
    );
    await _opener.open(artifact?.url ?? fallbackUrl);
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
