// Web factory: builds the real PushNotificationsWeb with its
// collaborators resolved from the app's injector (relay URL via
// resolveRelayUrl, owner pubkey via OwnerIdentityBridge — same access
// pattern as the WS hello in dependencies.dart / ws_transport.dart).
import 'dart:convert';

import 'package:app/config/dependencies.dart';
import 'package:app/data/preferences/preferences.dart';
import 'package:app/data/push/push_client.dart';
import 'package:app/data/push/push_notifications.dart';
import 'package:app/data/push/push_notifications_web.dart';
import 'package:app/data/transport/relay_config.dart';
import 'package:app/pairing/owner_identity_bridge.dart';
import 'package:cryptography/cryptography.dart';

PushNotifications createPushNotifications() {
  final prefs = injector.get<Preferences>();
  final bridge = injector.get<OwnerIdentityBridge>();
  final client = PushClient(baseUrlProvider: () => resolveRelayUrl(prefs));

  // Proof-of-possession for PUT/DELETE /push/*: Ed25519 sig over the
  // canonical bytes (relay/src/push/handler.rs). Null while the identity
  // hasn't booted or signing fails — the relay's rollout window accepts
  // unsigned calls (warn) until PITETHER_PUSH_REQUIRE_SIG=1.
  Future<({int ts, String sig})?> signPush(String peerId, String endpoint) async {
    try {
      final keyPair = await bridge.requireKeyPair();
      final ts = DateTime.now().millisecondsSinceEpoch ~/ 1000;
      final sig = await Ed25519()
          .sign(buildPushSigBytes(peerId, endpoint, ts), keyPair: keyPair);
      return (ts: ts, sig: base64.encode(sig.bytes));
    } catch (_) {
      return null;
    }
  }
  return PushNotificationsWeb(
    relayBase: () => resolveRelayUrl(prefs),
    // Standard base64 — the exact form the WS hello sends as `pubkey`
    // (ws_transport.dart). Null while the identity hasn't booted; the
    // service degrades to a logged failure in that case.
    ownerPeerId: () async {
      final pk = bridge.currentOwnerPk;
      return pk == null ? null : base64.encode(pk);
    },
    putSubscribe: (peerId, endpoint, p256dh, auth) async {
      final proof = await signPush(peerId, endpoint);
      final result = await client.subscribe(
        peerId: peerId,
        endpoint: endpoint,
        p256dh: p256dh,
        auth: auth,
        ts: proof?.ts,
        sig: proof?.sig,
      );
      return result is PushOpOk;
    },
    deleteSubscribe: (endpoint) async {
      final pk = bridge.currentOwnerPk;
      final peerId = pk == null ? null : base64.encode(pk);
      final proof =
          peerId == null ? null : await signPush(peerId, endpoint);
      final result = await client.unsubscribe(
        endpoint: endpoint,
        peerId: peerId,
        ts: proof?.ts,
        sig: proof?.sig,
      );
      return result is PushOpOk;
    },
  );
}
