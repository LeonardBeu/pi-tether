// Web bootstrap for push: publish window.piTetherPush (harness hook).
// The boot-time re-subscribe lives in app_router._BootState.load — it
// needs the Owner identity, which is only booted at that point.
import 'package:app/data/push/push_js_hook.dart';

Future<void> setupWebPush() async {
  exposePushHook();
}
