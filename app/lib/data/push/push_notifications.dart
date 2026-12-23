import 'package:app/data/push/push_state.dart';

import 'push_stub.dart' if (dart.library.js_interop) 'push_web_factory.dart';

/// Web push surface consumed by main(), the Settings toggle and the
/// `window.piTetherPush` JS hook.
///
/// Conditional import (same pattern as
/// `data/storage/secure_storage_factory.dart`): on web the real
/// implementation (`push_web_factory.dart` → `PushNotificationsWeb`,
/// which pulls package:web + dart:js_interop glue); everywhere else
/// the no-op stub, so native builds never compile the web glue.
abstract class PushNotifications {
  /// Current state for the UI + JS hook.
  PushState get state;

  /// Last failure reason (surfaced by the settings tile + JS hook). Null
  /// after a successful enable/disable; always null on non-web builds.
  String? get lastError;

  /// Subscribe: ask notification permission, fetch the VAPID key from
  /// the relay, register a PushSubscription, PUT /push/subscribe, and
  /// remember the endpoint so the next launch re-subscribes.
  Future<void> enable();

  /// Unsubscribe locally + DELETE /push/unsubscribe + forget the flag.
  Future<void> disable();

  /// Boot-time best-effort re-subscribe (flag set + permission still
  /// granted). Never throws — failures are logged, not propagated.
  Future<void> restoreIfEnabled();

  void dispose();
}

/// The app-wide singleton. Both import targets expose a factory named
/// [createPushNotifications].
final PushNotifications pushNotifications = createPushNotifications();
