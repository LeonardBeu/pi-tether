import 'dart:convert';

import 'package:app/domain/contracts/update_checker.dart';
import 'package:app/domain/entities/update_info.dart';
import 'package:dio/dio.dart';

/// Fetches the app's `latest.json` over HTTP (Dio — the same client the
/// mesh already uses, plan 24). Short timeout; any failure → `null` (never
/// throws), so the notice stays completely silent when offline/unavailable.
///
/// Mirrors the Cockpit manifest schema (plan 43/44), with 1 `android`/`apk`
/// artifact. Parsing/validation lives in [UpdateInfo.fromJson].
class UpdateCheckerImpl implements UpdateChecker {
  UpdateCheckerImpl({
    String? manifestUrl,
    Duration timeout = const Duration(seconds: 5),
    Dio? dio,
  })  : manifestUrl = manifestUrl ?? defaultManifestUrl,
        _dio = dio ?? _defaultDio(timeout);

  static const String defaultManifestUrl =
      'https://rp-s3.jacobmoura.work/downloads/app/latest.json';

  final String manifestUrl;
  final Dio _dio;

  static Dio _defaultDio(Duration timeout) {
    return Dio(
      BaseOptions(
        connectTimeout: timeout,
        sendTimeout: timeout,
        receiveTimeout: timeout,
        // We handle non-2xx statuses manually — don't let Dio throw.
        validateStatus: (_) => true,
        // Plain: manual jsonDecode, don't let Dio's parser trip over an
        // empty/non-JSON body on a 4xx/5xx.
        responseType: ResponseType.plain,
      ),
    );
  }

  @override
  Future<UpdateInfo?> fetchLatest() async {
    try {
      final response = await _dio.getUri<Object?>(Uri.parse(manifestUrl));
      if (response.statusCode != 200) return null;
      final data = response.data;
      final body = data is String ? data : null;
      if (body == null || body.isEmpty) return null;
      return UpdateInfo.fromJson(jsonDecode(body));
    } catch (_) {
      // sem rede / 404 / JSON inválido / schema errado → silencioso.
      return null;
    }
  }
}
