import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'web_secure_storage.dart';

FlutterSecureStorage createSecureStorage() => WebSecureStorage();