import 'dart:convert';

import 'package:dio/dio.dart';

import 'package:app/data/mesh/mesh_client.dart';

/// Outcome of the relay calls. DioExceptions never escape — every
/// branch returns a sealed result, same contract as [MeshClient].
sealed class PushOpResult {
  const PushOpResult();
}

/// Relay answered 2xx with a JSON body we could parse into [body].
final class PushOpOk extends PushOpResult {
  final Map<String, Object?> body;
  const PushOpOk(this.body);
}

/// Non-2xx, network failure, timeout, or unparsable body.
final class PushOpFailure extends PushOpResult {
  final String reason;
  const PushOpFailure(this.reason);
}

/// HTTP client for the relay `/push/*` endpoints (web push client).
///
/// Mirrors [MeshClient]'s conventions: lazily resolved base URL
/// (relay switch via Settings propagates), `validateStatus: (_) => true`
/// so every status is handled manually, plain responses json-decoded by
/// hand.
class PushClient {
  /// Lazily resolved base URL — typically `() => resolveRelayUrl(prefs)`.
  final String Function() baseUrlProvider;

  final Dio _dio;

  PushClient({required this.baseUrlProvider, Dio? dio})
      : _dio = dio ?? _defaultDio();

  static Dio _defaultDio() {
    return Dio(BaseOptions(
      connectTimeout: const Duration(seconds: 8),
      sendTimeout: const Duration(seconds: 8),
      receiveTimeout: const Duration(seconds: 8),
      validateStatus: (_) => true,
      responseType: ResponseType.plain,
    ));
  }

  Map<String, Object?>? _decodeBody(Object? data) {
    if (data is Map<String, Object?>) return data;
    if (data is String && data.isNotEmpty) {
      try {
        final parsed = jsonDecode(data);
        if (parsed is Map<String, Object?>) return parsed;
      } catch (_) {/* fall through */}
    }
    return null;
  }

  Uri _pushUri(String path) {
    final base = baseUrlProvider();
    final trimmed =
        base.endsWith('/') ? base.substring(0, base.length - 1) : base;
    return Uri.parse('$trimmed/push$path');
  }

  /// `GET /push/vapid` → `{"pubkey":"<b64url P-256 point>"}`.
  Future<PushOpResult> vapidPublicKey() async {
    try {
      final response = await _dio.getUri<Object?>(_pushUri('/vapid'),
          options: Options(responseType: ResponseType.plain));
      final body = _decodeBody(response.data);
      if (response.statusCode == 200 && body != null) {
        return PushOpOk(body);
      }
      return PushOpFailure('vapid: HTTP ${response.statusCode}');
    } catch (e) {
      return PushOpFailure('vapid: $e');
    }
  }

  /// `PUT /push/subscribe` — register the endpoint + keys for [peerId].
  Future<PushOpResult> subscribe({
    required String peerId,
    required String endpoint,
    required String p256dh,
    required String auth,
  }) async {
    try {
      final response = await _dio.putUri<Object?>(
        _pushUri('/subscribe'),
        data: jsonEncode({
          'peer_id': peerId,
          'endpoint': endpoint,
          'keys': {'p256dh': p256dh, 'auth': auth},
        }),
        options: Options(
          responseType: ResponseType.plain,
          contentType: 'application/json',
        ),
      );
      final body = _decodeBody(response.data);
      if (response.statusCode == 200 && body != null) {
        return PushOpOk(body);
      }
      return PushOpFailure('subscribe: HTTP ${response.statusCode}');
    } catch (e) {
      return PushOpFailure('subscribe: $e');
    }
  }

  /// `DELETE /push/unsubscribe` — drop the endpoint server-side.
  Future<PushOpResult> unsubscribe({required String endpoint}) async {
    try {
      final response = await _dio.deleteUri<Object?>(
        _pushUri('/unsubscribe'),
        data: jsonEncode({'endpoint': endpoint}),
        options: Options(
          responseType: ResponseType.plain,
          contentType: 'application/json',
        ),
      );
      final body = _decodeBody(response.data);
      if (response.statusCode == 200 && body != null) {
        return PushOpOk(body);
      }
      return PushOpFailure('unsubscribe: HTTP ${response.statusCode}');
    } catch (e) {
      return PushOpFailure('unsubscribe: $e');
    }
  }
}
