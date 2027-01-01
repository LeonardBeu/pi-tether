// Wire parsing of the `agent_notify` ServerMessage (notify_owner tool) and
// the `session_sync.agent_notify` opt-in flag the Pi gates notifications on.

import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('agent_notify ServerMessage', () {
    test('parses id + message + in_reply_to', () {
      final m = ServerMessage.fromJson({
        'type': 'agent_notify',
        'id': 'n1',
        'message': 'Tests passed: 42 passed, 0 failed.',
        'in_reply_to': 'turn-1',
      });
      final n = m as AgentNotify;
      expect(n.id, 'n1');
      expect(n.message, 'Tests passed: 42 passed, 0 failed.');
      expect(n.inReplyTo, 'turn-1');
    });

    test('in_reply_to is optional', () {
      final m = ServerMessage.fromJson({
        'type': 'agent_notify',
        'id': 'n2',
        'message': 'Build finished.',
      });
      expect((m as AgentNotify).inReplyTo, isNull);
    });
  });

  group('session_sync.agent_notify', () {
    test('emitted when opted in (default)', () {
      final j = SessionSync(id: 's1').toJson();
      expect(j['agent_notify'], isTrue);
    });

    test('omitted when opted out (Pi treats absence as disabled)', () {
      final j = SessionSync(id: 's1', agentNotify: false).toJson();
      expect(j.containsKey('agent_notify'), isFalse);
    });
  });
}
