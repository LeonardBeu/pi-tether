import 'package:app/domain/entities/update_info.dart';

/// Fetches the release manifest (`latest.json`). Contract in the domain; impl
/// (HTTP) in `data/update/`. **Best-effort**: any failure (no network, 404,
/// invalid JSON, wrong schema) returns `null` — never throws.
abstract class UpdateChecker {
  Future<UpdateInfo?> fetchLatest();
}
