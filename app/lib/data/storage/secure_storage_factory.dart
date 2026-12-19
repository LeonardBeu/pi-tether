import 'secure_storage_native.dart'
    if (dart.library.js_interop) 'secure_storage_web.dart' as impl;

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Keychain/Keystore on native, localStorage shim on web.
FlutterSecureStorage createSecureStorage() => impl.createSecureStorage();