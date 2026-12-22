// Web-only glue exposed to JS: window.piTetherPush = {enable, disable,
// state} — lets the e2e harness drive push without UI. Only imported
// on web; the conditional-import chain in push_notifications.dart
// guarantees this never loads in native builds.
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:app/data/push/push_notifications.dart';

@JS('window')
external JSObject get _window;

/// Publish `window.piTetherPush` bound to the push singleton.
/// Idempotent — re-calling just re-assigns the same object.
void exposePushHook() {
  final hook = JSObject();
  hook.setProperty('enable'.toJS, (([JSAny? _]) {
    return pushNotifications.enable().toJS;
  }).toJS);
  hook.setProperty('disable'.toJS, (([JSAny? _]) {
    return pushNotifications.disable().toJS;
  }).toJS);
  hook.setProperty('state'.toJS,
      (([JSAny? _]) => pushNotifications.state.name.toJS).toJS);
  // Debug aid for the e2e harness: surface the last failure reason.
  hook.setProperty('lastError'.toJS, (([JSAny? _]) {
    final Object? err = (pushNotifications as dynamic).lastError;
    return err == null ? null : (err as String).toJS;
  }).toJS);
  _window.setProperty('piTetherPush'.toJS, hook);
}
