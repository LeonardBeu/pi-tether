// Thin dart:js_interop wrappers over the browser APIs push needs
// (Notification, ServiceWorker, PushManager). The typed package:web
// bindings don't cover requestPermission/subscribe ergonomics, so
// this file keeps ALL the JS glue in one place — the rest of the
// service stays pure Dart and unit-testable.
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';


@JS('Notification.requestPermission')
external JSPromise<JSString> _requestPermission();

/// Ask the user; resolves 'granted' | 'denied' | 'default'.
Future<String> requestPermission() =>
    _requestPermission().toDart.then((s) => s.toDart);

/// Current `Notification.permission` WITHOUT prompting.
@JS('Notification.permission')
external JSString _permission();

String currentPermission() => _permission().toDart;

/// `navigator.serviceWorker.ready` — untyped because the typed
/// package:web surface for PushManager ergonomics is awkward.
@JS('navigator.serviceWorker.ready')
external JSPromise<JSObject> _swReady();

Future<JSObject> serviceWorkerReady() => _swReady().toDart;

/// Whether `navigator.serviceWorker` exists (push-capable browsers
/// all expose PushManager on it).
@JS('navigator.serviceWorker')
external JSObject? _navigatorSw();

bool swReadyAvailable() => _navigatorSw() != null;

/// `registration.pushManager.subscribe(options)` → subscription|null.
@JS('.pushManager.subscribe')
external JSPromise<JSObject?> _pushSubscribe(JSObject registration);

Future<JSObject?> pushSubscribe(
  JSObject registration, {
  required Uint8List applicationServerKey,
}) {
  final options = JSObject();
  options.setProperty('userVisibleOnly'.toJS, true.toJS);
  options.setProperty('applicationServerKey'.toJS, applicationServerKey.toJS);
  return _pushSubscribe(registration).toDart;
}

/// `registration.pushManager.getSubscription()` → existing|null.
@JS('.pushManager.getSubscription')
external JSPromise<JSObject?> _pushGetSubscription(JSObject registration);

Future<JSObject?> pushGetSubscription(JSObject registration) =>
    _pushGetSubscription(registration).toDart;

/// `subscription.endpoint` — push service URL.
@JS('.endpoint')
external JSString _endpoint(JSObject subscription);

String endpoint(JSObject subscription) => _endpoint(subscription).toDart;

/// `subscription.getKey(name)` → ArrayBuffer|null.
@JS('.getKey')
external JSArrayBuffer? _getKey(JSObject subscription, JSString name);

/// `subscription.unsubscribe()` → bool promise.
@JS('.unsubscribe')
external JSPromise<JSBoolean> _unsubscribe(JSObject subscription);

Future<bool> pushUnsubscribe(JSObject subscription) async =>
    (await _unsubscribe(subscription).toDart).toDart;

/// b64url encode raw bytes (url-safe alphabet, unpadded) — used for
/// subscription keys before PUT /push/subscribe.
String b64urlBytes(List<int> bytes) {
  const chars =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  final out = StringBuffer();
  for (var i = 0; i < bytes.length; i += 3) {
    final b0 = bytes[i];
    final b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    final b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out.write(chars[b0 >> 2]);
    out.write(chars[((b0 & 0x03) << 4) | (b1 >> 4)]);
    if (i + 1 < bytes.length) {
      out.write(chars[((b1 & 0x0F) << 2) | (b2 >> 6)]);
    }
    if (i + 2 < bytes.length) out.write(chars[b2 & 0x3F]);
  }
  return out.toString();
}

/// `subscription.getKey('p256dh'|'auth')` → b64url string, or null.
String? subscriptionKey(JSObject subscription, String name) {
  final buf = _getKey(subscription, name.toJS);
  if (buf == null) return null;
  return b64urlBytes(Uint8List.view(buf.toDart));
}
