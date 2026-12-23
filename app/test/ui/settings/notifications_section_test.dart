import 'package:app/data/push/push_notifications.dart';
import 'package:app/data/push/push_state.dart';
import 'package:app/ui/settings/settings_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

/// Fake push service with settable state/lastError (the tile reads both).
class _FakePush implements PushNotifications {
  _FakePush(this.state, {this.lastError});

  @override
  final PushState state;

  @override
  final String? lastError;

  @override
  Future<void> enable() async {}

  @override
  Future<void> disable() async {}

  @override
  Future<void> restoreIfEnabled() async {}

  @override
  void dispose() {}
}

void main() {
  Future<void> pumpSection(WidgetTester tester, PushNotifications push) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(500, 1200);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: NotificationsSection(notifications: push)),
    ));
  }

  testWidgets('denied state shows the blocked-in-browser hint', (tester) async {
    await pumpSection(tester, _FakePush(PushState.denied));
    expect(find.textContaining('Blocked in browser settings'), findsOneWidget);
  });

  testWidgets('unsupported state shows its own hint', (tester) async {
    await pumpSection(tester, _FakePush(PushState.unsupported));
    expect(find.textContaining('does not support web push'), findsOneWidget);
  });

  testWidgets('failed enable surfaces the lastError text', (tester) async {
    await pumpSection(
      tester,
      _FakePush(PushState.disabled,
          lastError: 'relay PUT /push/subscribe failed'),
    );
    expect(find.text('relay PUT /push/subscribe failed'), findsOneWidget);
  });
}
