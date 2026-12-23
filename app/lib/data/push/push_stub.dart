
import 'package:app/data/push/push_notifications.dart';
import 'package:app/data/push/push_state.dart';

/// Non-web implementation — every method is a no-op and [state]
/// reports [PushState.unsupported]. Never compiled on web (the
/// conditional import in `push_notifications.dart` picks
/// `push_web_factory.dart` there instead).
class PushNotificationsStub implements PushNotifications {
  @override
  PushState get state => PushState.unsupported;

  @override
  String? get lastError => null;

  @override
  Future<void> enable() async {}

  @override
  Future<void> disable() async {}

  @override
  Future<void> restoreIfEnabled() async {}

  @override
  void dispose() {}
}

PushNotifications createPushNotifications() => PushNotificationsStub();
