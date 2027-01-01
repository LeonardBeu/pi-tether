part of 'protocol.dart';

// ---------------------------------------------------------------------------
// SessionHistory + embedded event types
// ---------------------------------------------------------------------------

/// Reply to a `session_sync`. May arrive in batches; the final batch
/// sets `eos: true`. `truncated: true` indicates Pi had more events
/// than the requested `limit`/`offset` window and dropped the oldest —
/// the app pages backwards with a growing `offset` while it stays true.
class SessionHistory extends ServerMessage {
  final String inReplyTo;
  final int sessionStartedAt;
  final List<SessionHistoryEvent> events;
  final bool eos;
  final bool truncated;
  SessionHistory({
    required this.inReplyTo,
    required this.sessionStartedAt,
    required this.events,
    required this.eos,
    this.truncated = false,
  });

  factory SessionHistory.fromJson(Map<String, dynamic> j) => SessionHistory(
    inReplyTo: j['in_reply_to'] as String,
    sessionStartedAt: (j['session_started_at'] as num).toInt(),
    events: (j['events'] as List<dynamic>)
        .map((e) => SessionHistoryEvent.fromJson(e as Map<String, dynamic>))
        .toList(),
    eos: j['eos'] as bool,
    // Tolerate absence during the protocol transition window.
    truncated: (j['truncated'] as bool?) ?? false,
  );
}

sealed class SessionHistoryEvent {
  final int ts;
  const SessionHistoryEvent({required this.ts});

  factory SessionHistoryEvent.fromJson(Map<String, dynamic> j) {
    final ts = (j['ts'] as num).toInt();
    return switch (j['type'] as String?) {
      'user_input' => UserInputEvt(
        ts: ts,
        id: j['id'] as String,
        text: j['text'] as String,
        image: _firstImage(j['images']),
      ),
      'tool_request' => ToolRequestEvt(
        ts: ts,
        toolCallId: j['tool_call_id'] as String,
        tool: j['tool'] as String,
        args: j['args'],
      ),
      'tool_result' => ToolResultEvt(
        ts: ts,
        toolCallId: j['tool_call_id'] as String,
        result: j['result'],
        error: j['error'] as String?,
      ),
      'agent_message' => AgentMessageEvt(
        ts: ts,
        inReplyTo: j['in_reply_to'] as String,
        text: j['text'] as String,
      ),
      // Plan/32 — compaction replayed from history so the system bubble
      // survives a re-sync.
      'compaction' => CompactionEvt(
        ts: ts,
        summary: (j['summary'] as String?) ?? '',
        tokensBefore: (j['tokens_before'] as num?)?.toInt(),
      ),
      // Plan/73 — reasoning text replayed for thinking-capable apps.
      'thinking' => ThinkingEvt(
        ts: ts,
        inReplyTo: j['in_reply_to'] as String,
        text: j['text'] as String,
      ),
      final t => throw UnsupportedTypeException(t ?? ''),
    };
  }
}

class UserInputEvt extends SessionHistoryEvent {
  final String id;
  final String text;

  /// Plan/30 — image replayed from history (decision #8 — bytes always
  /// travel, so the bubble reconstructs on cold start / reconnect).
  final WireImage? image;

  const UserInputEvt({
    required super.ts,
    required this.id,
    required this.text,
    this.image,
  });
}

class ToolRequestEvt extends SessionHistoryEvent {
  final String toolCallId;
  final String tool;
  final dynamic args;
  const ToolRequestEvt({
    required super.ts,
    required this.toolCallId,
    required this.tool,
    required this.args,
  });
}

class ToolResultEvt extends SessionHistoryEvent {
  final String toolCallId;
  final dynamic result;
  final String? error;
  const ToolResultEvt({
    required super.ts,
    required this.toolCallId,
    this.result,
    this.error,
  });
}

class AgentMessageEvt extends SessionHistoryEvent {
  final String inReplyTo;
  final String text;
  const AgentMessageEvt({
    required super.ts,
    required this.inReplyTo,
    required this.text,
  });
}

/// Plan/32 — a context compaction replayed from `session_history`.
class CompactionEvt extends SessionHistoryEvent {
  final String summary;
  final int? tokensBefore;
  const CompactionEvt({
    required super.ts,
    required this.summary,
    this.tokensBefore,
  });
}

/// Plan/73 — reasoning text of an assistant turn replayed from
/// `session_history`; `inReplyTo` matches the [AgentMessageEvt] it precedes.
class ThinkingEvt extends SessionHistoryEvent {
  final String inReplyTo;
  final String text;
  const ThinkingEvt({
    required super.ts,
    required this.inReplyTo,
    required this.text,
  });
}

class PairError extends ServerMessage {
  final String inReplyTo;
  final String code;
  final String message;
  PairError({
    required this.inReplyTo,
    required this.code,
    required this.message,
  });

  factory PairError.fromJson(Map<String, dynamic> j) => PairError(
    inReplyTo: j['in_reply_to'] as String,
    code: j['code'] as String,
    message: j['message'] as String,
  );
}

