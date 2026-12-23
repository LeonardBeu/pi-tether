import 'package:app/domain/entities/update_info.dart';

/// State of the in-app update notice (plan 44). Only two cases: hidden
/// (nothing to show — iOS, no update, dismissed, manifest unavailable) or
/// visible with the [UpdateInfo] to announce.
sealed class UpdateBannerState {
  const UpdateBannerState();
}

/// Nothing to show. `const` → canonicalized, so `emit` dedupes by
/// identity without needing manual `==`.
final class UpdateBannerHidden extends UpdateBannerState {
  const UpdateBannerHidden();
}

/// There is a greater, non-dismissed version to announce.
final class UpdateBannerVisible extends UpdateBannerState {
  const UpdateBannerVisible(this.info);

  final UpdateInfo info;

  // Equality by version — re-emitting the same manifest does not trigger a rebuild.
  @override
  bool operator ==(Object other) =>
      other is UpdateBannerVisible && other.info.version == info.version;

  @override
  int get hashCode => info.version.hashCode;
}
