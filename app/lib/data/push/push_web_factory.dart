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

PushNotifications createPushNotifications() {
  final prefs = injector.get<Preferences>();
  final bridge = injector.get<OwnerIdentityBridge>();
  final client = PushClient(baseUrlProvider: () => resolveRelayUrl(prefs));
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
      final result = await client.subscribe(
        peerId: peerId,
        endpoint: endpoint,
        p256dh: p256dh,
        auth: auth,
      );
      return result is PushOpOk;
    },
    deleteSubscribe: (endpoint) async {
      final result = await client.unsubscribe(endpoint: endpoint);
      return result is PushOpOk;
    },
  );
}
