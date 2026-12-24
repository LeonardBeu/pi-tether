// Plan/73 — the thinking box: reasoning renders dimmed and EXPANDED by
// default; tapping the box collapses it (content gone), tapping again
// re-expands. Collapse state is per-widget ephemeral state, not persisted.
//
// Collapse-thinking setting — the default follows
// Preferences.collapseThinking; a tap overrides the setting for that box,
// and flipping the setting live-updates boxes that have not been tapped.

import 'package:app/data/preferences/preferences.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/ui/chat/widgets/agent_markdown.dart';
import 'package:app/ui/chat/widgets/streaming_bubble.dart';
import 'package:app/ui/chat/widgets/thinking_box.dart';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';

class _FakeSecureStorage implements FlutterSecureStorage {
  final Map<String, String> _store = {};

  @override
  Future<String?> read({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async =>
      _store[key];

  @override
  Future<void> write({
    required String key,
    required String? value,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    if (value == null) {
      _store.remove(key);
    } else {
      _store[key] = value;
    }
  }

  @override
  Future<void> delete({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    _store.remove(key);
  }

  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

void main() {
  Future<void> pump(
    WidgetTester tester,
    String text, {
    bool collapseThinking = false,
  }) async {
    final prefs = Preferences(_FakeSecureStorage());
    await prefs.setCollapseThinking(collapseThinking);
    await tester.pumpWidget(
      MaterialApp(
        home: ChangeNotifierProvider<Preferences>.value(
          value: prefs,
          child: Scaffold(body: ThinkingBox(text: text)),
        ),
      ),
    );
  }

  testWidgets('starts expanded with the reasoning visible', (tester) async {
    await pump(tester, 'weighing two options');

    expect(find.text('thinking'), findsOneWidget);
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);
  });

  testWidgets('tap collapses the content, tap again re-expands it', (
    tester,
  ) async {
    await pump(tester, 'weighing two options');

    await tester.tap(find.byKey(const Key('thinking-box')));
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsNothing);
    expect(find.text('thinking'), findsOneWidget);

    await tester.tap(find.byKey(const Key('thinking-box')));
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);
  });

  testWidgets(
    'a collapsed box keeps its own state across a rebuild of the SAME box',
    (tester) async {
      await pump(tester, 'first');
      await tester.tap(find.byKey(const Key('thinking-box')));
      await tester.pump();
      expect(find.byKey(const Key('thinking-content')), findsNothing);

      // New reasoning for the same widget instance stays collapsed.
      await pump(tester, 'second');
      expect(find.byKey(const Key('thinking-content')), findsNothing);
    },
  );

  testWidgets(
    'streaming bubble renders the live thinking box ABOVE the answer text',
    (tester) async {
      final prefs = Preferences(_FakeSecureStorage());
      await tester.pumpWidget(
        MaterialApp(
          home: ChangeNotifierProvider<Preferences>.value(
            value: prefs,
            child: Scaffold(
              body: StreamingBubble(
                const StreamingMessage(
                  inReplyTo: 'x',
                  buffer: 'the answer',
                  thinkingBuffer: 'weighing options',
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      expect(find.byKey(const Key('thinking-box')), findsOneWidget);
      expect(find.byKey(const Key('thinking-content')), findsOneWidget);

      final box = tester.getRect(find.byKey(const Key('thinking-box')));
      // Last markdown in tree order = the answer (the box holds the first).
      final answer = tester.getRect(find.byType(AgentMarkdown).last);
      expect(box.bottom, lessThanOrEqualTo(answer.top + 1));
      expect(find.byKey(const Key('streaming-cursor')), findsOneWidget);
    },
  );

  testWidgets('collapsed by default when the setting is on', (tester) async {
    await pump(tester, 'weighing two options', collapseThinking: true);

    expect(find.byKey(const Key('thinking-content')), findsNothing);
    expect(find.text('▸'), findsOneWidget);
  });

  testWidgets('tapping a collapsed box expands it', (tester) async {
    await pump(tester, 'weighing two options', collapseThinking: true);

    await tester.tap(find.byKey(const Key('thinking-box')));
    await tester.pump();

    expect(find.byKey(const Key('thinking-content')), findsOneWidget);
  });

  testWidgets('flipping the setting live-updates untapped boxes',
      (tester) async {
    final prefs = Preferences(_FakeSecureStorage());
    await tester.pumpWidget(
      MaterialApp(
        home: ChangeNotifierProvider<Preferences>.value(
          value: prefs,
          child: const Scaffold(body: ThinkingBox(text: 'reasoning')),
        ),
      ),
    );
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);

    await prefs.setCollapseThinking(true);
    await tester.pump();

    expect(find.byKey(const Key('thinking-content')), findsNothing);
  });

  testWidgets('a tap override wins over later setting flips',
      (tester) async {
    final prefs = Preferences(_FakeSecureStorage());
    await prefs.setCollapseThinking(true);
    await tester.pumpWidget(
      MaterialApp(
        home: ChangeNotifierProvider<Preferences>.value(
          value: prefs,
          child: const Scaffold(body: ThinkingBox(text: 'reasoning')),
        ),
      ),
    );

    // Expand via tap, then flip the setting off and back on — the box
    // must stay expanded: the override is per-box and sticky.
    await tester.tap(find.byKey(const Key('thinking-box')));
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);

    await prefs.setCollapseThinking(false);
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);

    await prefs.setCollapseThinking(true);
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);
  });
}
