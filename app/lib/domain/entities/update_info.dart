/// Release manifest (`latest.json` on the VPS) — contract with the CI/Site.
///
/// Schema (same as Cockpit, plan 43/44, with 1 Android artifact):
/// ```json
/// {
///   "version": "1.1.0",
///   "date": "2026-06-12",
///   "notes": "…",
///   "artifacts": [
///     { "platform": "android", "arch": "universal", "format": "apk",
///       "url": "…/PiTether.apk", "sha256": "…", "size": 0 }
///   ]
/// }
/// ```
class UpdateInfo {
  const UpdateInfo({
    required this.version,
    required this.date,
    required this.notes,
    required this.artifacts,
  });

  final String version;
  final String date;
  final String notes;
  final List<UpdateArtifact> artifacts;

  /// Parses the manifest. **Throws** `FormatException` if the shape is wrong
  /// (missing required fields / wrong type) — the checker treats it as "no
  /// update" and stays silent.
  factory UpdateInfo.fromJson(Object? json) {
    if (json is! Map) {
      throw const FormatException('manifest is not a JSON object');
    }
    final version = json['version'];
    if (version is! String || version.isEmpty) {
      throw const FormatException('invalid "version" field');
    }
    final rawArtifacts = json['artifacts'];
    if (rawArtifacts is! List) {
      throw const FormatException('invalid "artifacts" field');
    }
    return UpdateInfo(
      version: version,
      date: json['date'] is String ? json['date'] as String : '',
      notes: json['notes'] is String ? json['notes'] as String : '',
      artifacts: rawArtifacts
          .map(UpdateArtifact.fromJson)
          .toList(growable: false),
    );
  }

  /// Artifact matching [platform] + [format], preferring [arch]. The Android
  /// APK is `universal`, so the arch matches directly. `null` if there is no
  /// match (the UI falls back to the download page).
  UpdateArtifact? artifactFor({
    required String platform,
    required String format,
    required String arch,
  }) {
    final matches = artifacts.where(
      (a) => a.platform == platform && a.format == format,
    );
    if (matches.isEmpty) return null;
    for (final a in matches) {
      if (a.arch == arch) return a;
    }
    // No exact arch match → first of the format.
    return matches.first;
  }
}

class UpdateArtifact {
  const UpdateArtifact({
    required this.platform,
    required this.arch,
    required this.format,
    required this.url,
    required this.sha256,
    required this.size,
  });

  final String platform;
  final String arch;
  final String format;
  final String url;
  final String sha256;
  final int size;

  factory UpdateArtifact.fromJson(Object? json) {
    if (json is! Map) {
      throw const FormatException('artifact is not a JSON object');
    }
    final url = json['url'];
    final platform = json['platform'];
    final format = json['format'];
    if (url is! String || platform is! String || format is! String) {
      throw const FormatException('artifact with invalid required fields');
    }
    return UpdateArtifact(
      platform: platform,
      arch: json['arch'] is String ? json['arch'] as String : '',
      format: format,
      url: url,
      sha256: json['sha256'] is String ? json['sha256'] as String : '',
      size: json['size'] is num ? (json['size'] as num).toInt() : 0,
    );
  }
}
