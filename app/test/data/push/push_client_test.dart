import 'dart:convert';
import 'dart:typed_data';

import 'package:app/data/push/push_client.dart';
import 'package:app/data/push/push_restore.dart';
import 'package:app/data/push/url_base64.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';

/// Stub adapter — same pattern as mesh_client_test.dart: canned replies
/// keyed by 'METHOD /path', no network.
class _StubAdapter implements HttpClientAdapter {
  final Map<String, _Reply> replies = {};
  RequestOptions? lastOptions;
  String? lastBody;

  void on(String method, String path, _Reply reply) {
    replies['$method $path'] = reply;
  }

  @override
  void close({bool force = false}) {}

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    lastOptions = options;
    if (requestStream != null) {
      final bytes = <int>[];
      await for (final chunk in requestStream) {
        bytes.addAll(chunk);
      }
      lastBody = utf8.decode(bytes);
    } else {
      lastBody = null;
    }
    final reply = replies['${options.method} ${options.uri.path}'];
    if (reply == null) {
      throw StateError('No stub — registered: ${replies.keys.toList()}');
    }
    return ResponseBody.fromBytes(
      Uint8List.fromList(utf8.encode(reply.body)),
      reply.status,
      headers: const {
        Headers.contentTypeHeader: ['application/json'],
      },
    );
  }
}

class _Reply {
  final int status;
  final String body;
  const _Reply(this.status, this.body);
}

PushClient _makeClient(_StubAdapter adapter) {
  final dio = Dio(BaseOptions(
    validateStatus: (_) => true,
    responseType: ResponseType.plain,
  ))
    ..httpClientAdapter = adapter;
  return PushClient(
    baseUrlProvider: () => 'https://relay.example',
    dio: dio,
  );
}

void main() {
  group('urlBase64ToUint8Array', () {
    test('decodes padded b64url (url-safe alphabet) to raw bytes', () {
      // 32 bytes with high/nibble variety → contains -/_ in url-safe form.
      final raw = Uint8List.fromList(List.generate(32, (i) => (i * 7 + 3) & 0xFF));
      final b64url = base64Url.encode(raw).replaceAll('=', '');
      expect(urlBase64ToUint8Array(b64url), raw);
    });

    test('handles strings without padding and mixed +/', () {
      final raw = Uint8List.fromList([0xFB, 0xFF, 0xBF]); // + / / in std b64
      final std = base64.encode(raw); // "+/8=" style, unpadded here
      final unpadded = std.replaceAll('=', '');
      expect(urlBase64ToUint8Array(unpadded), raw);
    });

    test('round-trips a 65-byte uncompressed P-256 point', () {
      final raw = Uint8List(65)
        ..[0] = 0x04
        ..fillRange(1, 65, 0xAB);
      final b64url = base64Url.encode(raw).replaceAll('=', '');
      expect(urlBase64ToUint8Array(b64url), raw);
    });
  });

  group('PushClient', () {
    test('vapidPublicKey: 200 + JSON body → PushOpOk with pubkey', () async {
      final adapter = _StubAdapter()
        ..on('GET', '/push/vapid',
            const _Reply(200, '{"pubkey":"BK7y-key"}'));
      final result = await _makeClient(adapter).vapidPublicKey();
      expect(result, isA<PushOpOk>());
      expect((result as PushOpOk).body['pubkey'], 'BK7y-key');
      expect(adapter.lastOptions?.uri.path, '/push/vapid');
    });

    test('vapidPublicKey: non-200 → PushOpFailure with status', () async {
      final adapter = _StubAdapter()
        ..on('GET', '/push/vapid', const _Reply(503, '{"error":"nope"}'));
      final result = await _makeClient(adapter).vapidPublicKey();
      expect(result, isA<PushOpFailure>());
      expect((result as PushOpFailure).reason, contains('503'));
    });

    test('subscribe: PUTs the relay contract body and accepts {ok:true}',
        () async {
      final adapter = _StubAdapter()
        ..on('PUT', '/push/subscribe', const _Reply(200, '{"ok":true}'));
      final result = await _makeClient(adapter).subscribe(
        peerId: 'peer-abc',
        endpoint: 'https://push.example/sub/1',
        p256dh: 'p256dh-key',
        auth: 'auth-key',
      );
      expect(result, isA<PushOpOk>());
      final sent = jsonDecode(adapter.lastBody!) as Map<String, Object?>;
      expect(sent['peer_id'], 'peer-abc');
      expect(sent['endpoint'], 'https://push.example/sub/1');
      expect(sent['keys'], {'p256dh': 'p256dh-key', 'auth': 'auth-key'});
      // No proof fields when ts/sig omitted (lenient rollout window).
      expect(sent.containsKey('ts'), isFalse);
      expect(sent.containsKey('sig'), isFalse);
    });

    test('subscribe: carries ts + sig proof-of-possession when given',
        () async {
      final adapter = _StubAdapter()
        ..on('PUT', '/push/subscribe', const _Reply(200, '{"ok":true}'));
      final result = await _makeClient(adapter).subscribe(
        peerId: 'peer-abc',
        endpoint: 'https://push.example/sub/1',
        p256dh: 'p256dh-key',
        auth: 'auth-key',
        ts: 1700000000,
        sig: 'c2ln',
      );
      expect(result, isA<PushOpOk>());
      final sent = jsonDecode(adapter.lastBody!) as Map<String, Object?>;
      expect(sent['ts'], 1700000000);
      expect(sent['sig'], 'c2ln');
    });

    test('buildPushSigBytes matches the relay canonical contract', () {
      // b"pitether-push-v1" || peer_id || endpoint || ts (decimal string)
      expect(
        buildPushSigBytes('peer-abc', 'https://push.example/sub/1', 1700000000),
        utf8.encode('pitether-push-v1peer-abchttps://push.example/sub/1' + '1700000000'),
      );
    });

    test('unsubscribe: DELETEs {"endpoint":...} and accepts {ok:true}',
        () async {
      final adapter = _StubAdapter()
        ..on('DELETE', '/push/unsubscribe', const _Reply(200, '{"ok":true}'));
      final result = await _makeClient(adapter)
          .unsubscribe(endpoint: 'https://push.example/sub/1');
      expect(result, isA<PushOpOk>());
      final sent = jsonDecode(adapter.lastBody!) as Map<String, Object?>;
      expect(sent['endpoint'], 'https://push.example/sub/1');
      expect(sent.containsKey('peer_id'), isFalse);
      expect(sent.containsKey('ts'), isFalse);
      expect(sent.containsKey('sig'), isFalse);
    });

    test('unsubscribe: carries peer_id + ts + sig when given', () async {
      final adapter = _StubAdapter()
        ..on('DELETE', '/push/unsubscribe', const _Reply(200, '{"ok":true}'));
      final result = await _makeClient(adapter).unsubscribe(
        endpoint: 'https://push.example/sub/1',
        peerId: 'peer-abc',
        ts: 1700000000,
        sig: 'c2ln',
      );
      expect(result, isA<PushOpOk>());
      final sent = jsonDecode(adapter.lastBody!) as Map<String, Object?>;
      expect(sent['endpoint'], 'https://push.example/sub/1');
      expect(sent['peer_id'], 'peer-abc');
      expect(sent['ts'], 1700000000);
      expect(sent['sig'], 'c2ln');
    });

    test('failure branch: unparsable body on 200 → PushOpFailure', () async {
      final adapter = _StubAdapter()
        ..on('GET', '/push/vapid', const _Reply(200, 'not-json'));
      final result = await _makeClient(adapter).vapidPublicKey();
      expect(result, isA<PushOpFailure>());
    });
  });

  // R4 client: restoreIfEnabled deregisters the dead relay row when the
  // local subscription is gone (the seam it runs through — VM-safe).
  group('cleanupGoneSubscription', () {
    test('deregisters the stale endpoint, then clears the flag', () async {
      final calls = <String>[];
      await cleanupGoneSubscription(
        endpoint: 'https://push.example/sub/1',
        deleteSubscribe: (e) async {
          calls.add('delete:$e');
          return true;
        },
        clearEndpoint: () async => calls.add('clear'),
      );
      expect(calls, ['delete:https://push.example/sub/1', 'clear']);
    });

    test('clears the flag even when the relay call throws', () async {
      final calls = <String>[];
      await cleanupGoneSubscription(
        endpoint: 'https://push.example/sub/1',
        deleteSubscribe: (e) async => throw StateError('relay down'),
        clearEndpoint: () async => calls.add('clear'),
      );
      expect(calls, ['clear']);
    });
  });
}
