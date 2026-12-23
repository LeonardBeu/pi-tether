import 'package:app/ui/core/widgets/sheet_scaffold.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> _openSheet(
  WidgetTester tester,
  Widget child, {
  void Function()? onPopped,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (ctx) => ElevatedButton(
            child: const Text('open'),
            onPressed: () async {
              await showModalBottomSheet<void>(
                context: ctx,
                isScrollControlled: true,
                builder: (_) => child,
              );
              onPopped?.call();
            },
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('renders the title', (tester) async {
    await _openSheet(
      tester,
      const SheetScaffold(title: 'Sheet title', child: SizedBox.shrink()),
    );
    expect(find.text('Sheet title'), findsOneWidget);
  });

  testWidgets('back button pops the sheet', (tester) async {
    var popped = false;
    await _openSheet(
      tester,
      SheetScaffold(
        back: true,
        title: 'T',
        child: const SizedBox.shrink(),
      ),
      onPopped: () => popped = true,
    );
    await tester.tap(find.byTooltip('Back'));
    await tester.pumpAndSettle();
    expect(popped, isTrue);
    expect(find.text('T'), findsNothing);
  });

  testWidgets('scroll content is scrollable', (tester) async {
    await _openSheet(
      tester,
      SheetScaffold(
        title: 'T',
        scroll: true,
        child: SizedBox(height: 3000, key: const Key('tall')),
      ),
    );
    expect(find.byKey(const Key('tall')), findsOneWidget);
    final before = tester.getTopLeft(find.byKey(const Key('tall'))).dy;
    // Drag from a point inside the visible sheet area (the 3000px child's
    // own center is off-screen, so drag by coordinate, not by widget).
    await tester.dragFrom(const Offset(400, 400), const Offset(0, -300));
    await tester.pumpAndSettle();
    final after = tester.getTopLeft(find.byKey(const Key('tall'))).dy;
    expect(after, lessThan(before));
  });
}