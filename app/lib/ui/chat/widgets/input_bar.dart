import 'dart:async';

import 'package:app/data/images/image_picker_service.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/ui/chat/attachment/states/attachment_state.dart';
import 'package:app/ui/chat/attachment/viewmodels/attachment_viewmodel.dart';
import 'package:app/ui/chat/voice/states/voice_input_state.dart';
import 'package:app/ui/chat/voice/viewmodels/voice_input_viewmodel.dart';
import 'package:app/ui/chat/voice/widgets/recording_strip.dart';
import 'package:app/ui/core/themes/themes.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

// InputBar — bottom message composer.
// - Disabled (grayed) when offline.
// - During streaming, empty composer shows Stop; typed text sends steering.
// - Plan/28 — quick actions (⚙) icon sits to the left of the attach
//   button and is visible only while the field is empty (so it never
//   competes with the send affordance).
// - Plan/29 — when [voice] is provided, the mic becomes hold-to-talk:
//   long-press starts recording (a WhatsApp-style RecordingStrip replaces
//   the row), slide left past the threshold cancels, release transcribes
//   and drops the text into the (empty) field for manual review/send. The
//   recognizer never auto-sends.

/// One-shot UI hint the composer asks the host page to surface (snackbar /
/// settings deep-link). Keeps InputBar free of `BuildContext`-bound effects.
enum VoiceHint {
  /// User tapped the mic instead of holding it.
  holdToTalk,

  /// Mic / speech permission was denied — guide to system Settings (#10).
  permissionDenied,
}

class InputBar extends StatefulWidget {
  final bool disabled; // offline or no peer
  final bool streaming; // show cancel instead of send
  final void Function(String text) onSend;

  /// Saved composer text for the active peer and room.
  final String initialDraft;

  /// Reports composer changes so the host can persist them.
  final void Function(String text)? onDraftChanged;
  final VoidCallback? onCancel;
  final VoidCallback? onOpenQuickActions;
  final VoidCallback? onStartAudio;

  /// Pi-side queued follow-ups. Empty means no queued messages.
  final List<QueuedMsg> queuedMessages;
  final void Function(String text)? onSetQueued;
  final void Function(String id)? onClearQueued;

  /// Plan/29 — voice-input ViewModel. When null the mic falls back to the
  /// legacy [onStartAudio] tap (and existing tests pump InputBar without it).
  final VoiceInputViewModel? voice;

  /// Plan/29 — surfaces a [VoiceHint] to the host page for a snackbar /
  /// settings deep-link.
  final void Function(VoiceHint hint)? onVoiceHint;

  /// Plan/30 — image-attachment ViewModel (preview state + model vision).
  /// Null in tests / when attachments aren't wired.
  final AttachmentViewModel? attachment;

  /// Plan/30 — open the Camera/Gallery sheet. Null disables the attach
  /// button (offline/streaming); vision/has-image gating is internal.
  final VoidCallback? onOpenAttach;

  /// Remote @-file completion. When set, typing an `@token` shows a
  /// suggestion popup; picking one (tap, Tab, or Enter) inserts
  /// `@<path>` (quoted when the path contains a space). The message is
  /// sent as plain text — the Pi/model reads the file itself, like the
  /// TUI. Null disables the popup.
  final Future<List<FileSuggestion>> Function(String query)? onCompleteFiles;

  const InputBar({
    super.key,
    required this.onSend,
    this.initialDraft = '',
    this.onDraftChanged,
    this.onCancel,
    this.onOpenQuickActions,
    this.onStartAudio,
    this.queuedMessages = const [],
    this.onSetQueued,
    this.onClearQueued,
    this.voice,
    this.onVoiceHint,
    this.attachment,
    this.onOpenAttach,
    this.onCompleteFiles,
    this.disabled = false,
    this.streaming = false,
  });

  @override
  State<InputBar> createState() => _InputBarState();
}

class _InputBarState extends State<InputBar> {
  /// How far left the press must slide to arm slide-to-cancel (logical px).
  static const double _cancelThreshold = 90;

  final _controller = TextEditingController();
  // Owns the field's focus so we can intercept hardware Enter on its OWN
  // node (the primary/leaf focus). An ancestor Focus runs too late: the
  // FocusManager dispatches leaf→root, so the field's multiline newline
  // handling would consume Enter before an ancestor ever sees it.
  late final FocusNode _focusNode = FocusNode(onKeyEvent: _onComposerKey);
  bool _empty = true;
  bool _cancelArmed = false;

  // Remote @-file completion state.
  List<FileSuggestion> _suggestions = const [];
  int _suggestionIndex = 0;
  int _tokenStart = -1;
  Timer? _completeDebounce;
  int _completeGen = 0;
  // Token text inserted by _applySuggestion for a file (not a directory).
  // The controller listener fires synchronously on insertion, so suppress
  // the re-query for exactly this token — otherwise the popup reopens on
  // the just-inserted file and the next Enter accepts instead of sending.
  String? _appliedFileToken;
  int _appliedFileStart = -1;
  // True while the hold-to-talk gesture is active. Lets `_beginVoice` tell
  // whether the user is still holding once `startRecording` resolves — if not
  // (the permission prompt ended the hold), the recording is discarded.
  bool _holding = false;
  StreamSubscription<String>? _transcriptSub;

  @override
  void initState() {
    super.initState();
    _controller.text = widget.initialDraft;
    _empty = widget.initialDraft.isEmpty;
    _controller.selection = TextSelection.collapsed(
      offset: _controller.text.length,
    );
    _controller.addListener(_onTextChange);
    _subscribeTranscripts();
  }

  @override
  void didUpdateWidget(InputBar old) {
    super.didUpdateWidget(old);
    if (old.initialDraft != widget.initialDraft &&
        widget.initialDraft != _controller.text) {
      _controller.text = widget.initialDraft;
      _controller.selection = TextSelection.collapsed(
        offset: _controller.text.length,
      );
    }
    if (!identical(old.voice, widget.voice)) {
      _transcriptSub?.cancel();
      _subscribeTranscripts();
    }
    // Completion is gated on the callback + enabled state; when either
    // goes away, drop any pending query and visible suggestions.
    if (!identical(old.onCompleteFiles, widget.onCompleteFiles) ||
        old.disabled != widget.disabled) {
      if (widget.onCompleteFiles == null || widget.disabled) {
        _clearSuggestions();
      } else {
        _scheduleCompletion();
      }
    }
  }

  void _subscribeTranscripts() {
    _transcriptSub = widget.voice?.transcripts.listen(_onTranscript);
  }

  void _onTranscript(String text) {
    if (!mounted || text.isEmpty) return; // empty → no-op (#12)
    // The field is empty by construction (mic only shows when empty), so we
    // replace rather than concatenate (#non-objetivo: no merge).
    _controller.text = text;
    _controller.selection = TextSelection.collapsed(offset: text.length);
  }

  void _onTextChange() {
    widget.onDraftChanged?.call(_controller.text);
    _scheduleCompletion();
    final next = _controller.text.isEmpty;
    if (next == _empty) return;
    setState(() {
      _empty = next;
    });
  }

  @override
  void dispose() {
    _completeDebounce?.cancel();
    _transcriptSub?.cancel();
    _controller.removeListener(_onTextChange);
    _controller.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  // --- remote @-file completion -------------------------------------------

  /// Delimiters that end an `@token` (mirrors pi-tui's PATH_DELIMITERS
  /// plus newline).
  static const _tokenDelimiters = {' ', '\t', '"', "'", '=', '\n'};

  /// The `@token` ending at the caret, if the caret sits inside one.
  /// Returns `(start, query)` — start is the index of `@`, query is the
  /// raw text after `@` (leading quote stripped for `@"...` forms).
  ({int start, String query})? _activeMention() {
    final sel = _controller.selection;
    if (!sel.isValid) return null;
    final text = _controller.text;
    final cursor = sel.start.clamp(0, text.length);
    // Quoted form `\"path with spaces\"`: a space is a delimiter, so the
    // backward scan below would stop inside the quote. If the last `\"`
    // before the caret opens a quoted `@` token, the token runs to the
    // caret (no closing quote yet, by construction of "last").
    if (cursor > 0) {
      final lastQuote = text.lastIndexOf('"', cursor - 1);
      if (lastQuote >= 1 &&
          text[lastQuote - 1] == '@' &&
          (lastQuote - 1 == 0 ||
              _tokenDelimiters.contains(text[lastQuote - 2]))) {
        return (
          start: lastQuote - 1,
          query: text.substring(lastQuote + 1, cursor),
        );
      }
    }
    var start = cursor;
    while (start > 0 && !_tokenDelimiters.contains(text[start - 1])) {
      start--;
    }
    // `\"` is a delimiter, but `\"` right after `@` opens a quoted path
    // (`@\"my file.ts\"`) — step over it so the token still starts at `@`.
    if (start > 0 &&
        text[start - 1] == '"' &&
        start >= 2 &&
        text[start - 2] == '@' &&
        (start - 2 == 0 || _tokenDelimiters.contains(text[start - 3]))) {
      start -= 2;
    }
    if (start >= cursor || text[start] != '@') return null;
    if (start > 0 && !_tokenDelimiters.contains(text[start - 1])) return null;
    var query = text.substring(start + 1, cursor);
    if (query.startsWith('"')) query = query.substring(1);
    return (start: start, query: query);
  }

  /// End of the `@token` that starts at [start], scanning forward from
  /// [from] (the caret). A closing `\"` is included; other delimiters end
  /// the token. Used so accepting a suggestion replaces the whole token
  /// even when the caret sits mid-token.
  int _tokenEnd(int start, int from) {
    final text = _controller.text;
    // Quoted token: spaces inside the quotes are content, so the token
    // runs to the closing quote (or end of text if not closed yet).
    if (start + 1 < text.length && text[start + 1] == '"') {
      final close = text.indexOf('"', from);
      return close == -1 ? text.length : close + 1;
    }
    var end = from.clamp(start, text.length);
    while (end < text.length) {
      final ch = text[end];
      if (ch == '"') {
        // Closing quote of a quoted path — include it and stop.
        if (text.substring(start + 1, end).contains('"')) {
          end++;
          break;
        }
        break;
      }
      if (_tokenDelimiters.contains(ch)) break;
      end++;
    }
    return end;
  }

  void _clearSuggestions() {
    _completeDebounce?.cancel();
    _completeGen++;
    if (_suggestions.isEmpty) return;
    setState(() {
      _suggestions = const [];
      _tokenStart = -1;
    });
  }

  void _scheduleCompletion() {
    _completeDebounce?.cancel();
    // Capture the callback now: the parent may rebuild with a null one
    // before the debounce fires, and `widget.onCompleteFiles!` would throw.
    final callback = widget.onCompleteFiles;
    if (callback == null || widget.disabled) {
      _clearSuggestions();
      return;
    }
    final active = _activeMention();
    if (active == null) {
      _clearSuggestions();
      return;
    }
    // Just-inserted file token: don't re-query it (see _appliedFileToken).
    // Clear on any further edit — the token text no longer matches.
    if (_appliedFileToken != null &&
        active.start == _appliedFileStart &&
        _controller.text.substring(
              active.start,
              _tokenEnd(active.start, _controller.selection.start),
            ) ==
            _appliedFileToken) {
      _appliedFileToken = null;
      _clearSuggestions();
      return;
    }
    _appliedFileToken = null;
    // Drop previous results immediately so a stale list is never
    // selectable while the new query debounces.
    if (_suggestions.isNotEmpty) {
      setState(() => _suggestions = const []);
    }
    final gen = ++_completeGen;
    _completeDebounce = Timer(const Duration(milliseconds: 120), () async {
      if (!mounted || gen != _completeGen) return;
      final current = _activeMention();
      if (current == null || current.start != active.start || current.query != active.query) {
        return;
      }
      final results = await callback(active.query);
      if (!mounted || gen != _completeGen) return;
      // Drop stale replies if the caret moved on meanwhile.
      final still = _activeMention();
      if (still == null || still.start != active.start || still.query != active.query) {
        return;
      }
      setState(() {
        _suggestions = results;
        _suggestionIndex = 0;
        _tokenStart = active.start;
      });
    });
  }

  void _applySuggestion(FileSuggestion suggestion) {
    final sel = _controller.selection;
    if (!sel.isValid || _tokenStart < 0) return;
    final text = _controller.text;
    // Replace the whole token, not just up to the caret: a mid-token
    // caret must not leave the trailing suffix behind.
    final end = _tokenEnd(_tokenStart, sel.start);
    final path = suggestion.path;
    final insertion = path.contains(' ') ? '@"$path"' : '@$path';
    // Set suppression BEFORE assigning the controller value — the
    // listener fires synchronously and would otherwise re-query.
    if (suggestion.isDir) {
      _appliedFileToken = null;
    } else {
      _appliedFileToken = insertion;
      _appliedFileStart = _tokenStart;
    }
    final next = text.replaceRange(_tokenStart, end, insertion);
    _controller.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(offset: _tokenStart + insertion.length),
    );
    // For directories the trailing `/` keeps the popup open: _onTextChange
    // re-queries and drills in. For files the suppression above keeps the
    // popup closed so the next Enter sends.
    _focusNode.requestFocus();
  }

  bool get _popupOpen => _suggestions.isNotEmpty && !widget.disabled;

  void _submit() {
    _clearSuggestions();
    final text = _controller.text.trim();
    // Plan/30 — an attached image makes an empty-caption send valid.
    final hasImage = widget.attachment?.hasImage ?? false;
    if (text.isEmpty && !hasImage) return;
    _controller.clear();
    widget.onSend(text);
  }

  void _editQueued(QueuedMsg item) {
    if (!item.editable) return;
    widget.onClearQueued?.call(item.id);
    _controller.text = item.text;
    _controller.selection = TextSelection.collapsed(offset: item.text.length);
    _focusNode.requestFocus();
  }

  /// Hardware-keyboard behaviour (iPad keyboard case, etc.): plain Enter
  /// SENDS, Shift+Enter inserts a newline. On a touch soft-keyboard the
  /// newline arrives via `performAction` (not a key event), so this never
  /// fires there — the field keeps growing and the user sends with the
  /// composer button, exactly as before.
  KeyEventResult _onComposerKey(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    // @-file popup takes precedence over submit: Tab/Enter accept the
    // highlighted suggestion, arrows move, Escape dismisses. Skip while
    // mid-IME-composition: Enter/arrows belong to the IME candidate list.
    if (_popupOpen && _controller.value.composing.isCollapsed) {
      final key = event.logicalKey;
      if (key == LogicalKeyboardKey.arrowDown) {
        setState(() {
          _suggestionIndex = (_suggestionIndex + 1) % _suggestions.length;
        });
        return KeyEventResult.handled;
      }
      if (key == LogicalKeyboardKey.arrowUp) {
        setState(() {
          _suggestionIndex =
              (_suggestionIndex - 1 + _suggestions.length) % _suggestions.length;
        });
        return KeyEventResult.handled;
      }
      // Shift+Enter keeps its newline meaning even with the popup open.
      final isAcceptKey =
          key == LogicalKeyboardKey.tab ||
          ((key == LogicalKeyboardKey.enter ||
                  key == LogicalKeyboardKey.numpadEnter) &&
              !HardwareKeyboard.instance.isShiftPressed);
      if (isAcceptKey) {
        _applySuggestion(_suggestions[_suggestionIndex]);
        return KeyEventResult.handled;
      }
      if (key == LogicalKeyboardKey.escape) {
        _clearSuggestions();
        return KeyEventResult.handled;
      }
    }
    final isEnter =
        event.logicalKey == LogicalKeyboardKey.enter ||
        event.logicalKey == LogicalKeyboardKey.numpadEnter;
    if (!isEnter) return KeyEventResult.ignored;
    // TEMP diag (input multiline Enter): if this line never prints when you
    // press Enter on the emulator, Android is routing it through the IME and
    // NOT as a hardware key event — remove once the behaviour is confirmed.
    debugPrint(
      '[input.enter] shift=${HardwareKeyboard.instance.isShiftPressed} '
      'disabled=${widget.disabled} streaming=${widget.streaming}',
    );
    // Don't intercept while disabled, or mid-IME-composition (a CJK
    // candidate is confirmed with Enter, not sent) — let the field/IME deal.
    if (widget.disabled || !_controller.value.composing.isCollapsed) {
      return KeyEventResult.ignored;
    }
    if (HardwareKeyboard.instance.isShiftPressed) {
      // Shift+Enter → newline. Inserted explicitly (and consumed) so the
      // behaviour is identical on every platform instead of depending on
      // the framework's default multiline key handling.
      _insertNewlineAtCursor();
      return KeyEventResult.handled;
    }
    _submit();
    return KeyEventResult.handled;
  }

  /// Replaces the current selection (or inserts at the caret) with a newline
  /// and leaves the caret right after it.
  void _insertNewlineAtCursor() {
    final value = _controller.value;
    final sel = value.selection;
    if (!sel.isValid) {
      final text = '${value.text}\n';
      _controller.value = TextEditingValue(
        text: text,
        selection: TextSelection.collapsed(offset: text.length),
      );
      return;
    }
    final text = '${sel.textBefore(value.text)}\n${sel.textAfter(value.text)}';
    _controller.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: sel.start + 1),
    );
  }

  // --- voice gesture ---------------------------------------------------------

  void _onVoiceStart() {
    _holding = true;
    if (_cancelArmed) setState(() => _cancelArmed = false);
    unawaited(_beginVoice());
  }

  Future<void> _beginVoice() async {
    final voice = widget.voice;
    if (voice == null) return;
    await voice.startRecording();
    if (!mounted) return;
    // Bug fix: on first use the OS permission prompt steals the hold — the
    // finger lifts to tap "Allow", so the press ends BEFORE recording actually
    // begins (state isn't VoiceRecording yet, so the release no-ops). When
    // `startRecording` then resolves and starts, the composer was left stuck
    // "recording" with no finger down. If the gesture is already over by the
    // time we get here, discard that phantom recording.
    if (!_holding && voice.state is VoiceRecording) {
      await voice.cancel();
      if (!mounted) return;
    }
    final s = voice.state;
    if (s is VoiceUnavailable &&
        s.reason == VoiceUnavailableReason.permissionDenied) {
      widget.onVoiceHint?.call(VoiceHint.permissionDenied);
    }
  }

  void _onVoiceMove(LongPressMoveUpdateDetails details) {
    if (widget.voice?.state is! VoiceRecording) return;
    final armed = details.offsetFromOrigin.dx < -_cancelThreshold;
    if (armed != _cancelArmed) setState(() => _cancelArmed = armed);
  }

  void _onVoiceEnd() {
    _holding = false;
    final voice = widget.voice;
    final armed = _cancelArmed;
    if (_cancelArmed) setState(() => _cancelArmed = false);
    if (voice == null || voice.state is! VoiceRecording) return;
    if (armed) {
      unawaited(voice.cancel());
    } else {
      // Transcript arrives via voice.transcripts → _onTranscript, the same
      // path the 60s cap uses — release never populates the field directly.
      unawaited(voice.stopAndTranscribe());
    }
  }

  void _onVoiceTap() => widget.onVoiceHint?.call(VoiceHint.holdToTalk);

  @override
  Widget build(BuildContext context) {
    final listenables = <Listenable>[
      if (widget.voice != null) widget.voice!,
      if (widget.attachment != null) widget.attachment!,
    ];
    if (listenables.isEmpty) return _composer(context);
    // Rebuild on every voice/attachment emit (tick / level / availability /
    // pick) so the strip + preview animate even when no ancestor watches them.
    return ListenableBuilder(
      listenable: Listenable.merge(listenables),
      builder: (context, _) => _composer(context),
    );
  }

  Widget _composer(BuildContext context) {
    final colors = context.colors;
    final voiceState = widget.voice?.state;
    final attachState = widget.attachment?.state;
    final canInteract = !widget.disabled;
    final hasQuickActions = widget.onOpenQuickActions != null;
    final recording = voiceState is VoiceRecording;
    final transcribing = voiceState is VoiceTranscribing;
    final showStrip = recording || transcribing;
    final voiceUnsupported =
        voiceState is VoiceUnavailable &&
        voiceState.reason == VoiceUnavailableReason.unsupported;

    // Plan/30 — attachment.
    final hasImage = attachState is AttachmentAttached;
    final visionBlocked = attachState?.attachBlockedByVision ?? false;
    final hasContent = !_empty || hasImage;
    final attachEnabled =
        widget.onOpenAttach != null &&
        canInteract &&
        !widget.streaming &&
        !showStrip &&
        !visionBlocked &&
        !hasImage;

    final showQuickActions =
        _empty &&
        !hasImage &&
        canInteract &&
        !widget.streaming &&
        !showStrip &&
        hasQuickActions;

    // During a working turn with typed content, the main action sends steering;
    // keep a compact Stop affordance beside it so cancellation remains reachable.
    final showInlineStop =
        widget.streaming &&
        hasContent &&
        canInteract &&
        !showStrip &&
        widget.onCancel != null;

    return Container(
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 22),
      decoration: BoxDecoration(
        color: colors.bg,
        border: Border(top: BorderSide(color: colors.border)),
      ),
      child: Stack(
        children: [
          Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (_popupOpen)
                _FileSuggestionPopup(
                  suggestions: _suggestions,
                  selectedIndex: _suggestionIndex,
                  onSelected: _applySuggestion,
                ),
              if (hasImage)
                _AttachmentPreview(
                  image: attachState.image,
                  onRemove: widget.attachment!.removeImage,
                ),
              for (final item in widget.queuedMessages)
                _QueuedMessagePreview(
                  text: item.text,
                  editable: item.editable,
                  onTap: item.editable ? () => _editQueued(item) : null,
                  onClear: item.editable
                      ? () => widget.onClearQueued?.call(item.id)
                      : null,
                ),
              Row(
                children: [
                  _QuickActionsButton(
                    show: showQuickActions,
                    onPressed: widget.onOpenQuickActions,
                  ),
                  _AttachButton(
                    enabled: attachEnabled,
                    onTap: widget.onOpenAttach,
                  ),
                  const SizedBox(width: 10),
                  // Text field (doubles as the image caption when one is set).
                  Expanded(
                    child: TextField(
                      // Intercept hardware Enter on the field's OWN focus
                      // node (the primary/leaf): plain Enter sends,
                      // Shift+Enter newlines — see _onComposerKey. Must be
                      // the leaf, not an ancestor Focus, or the multiline
                      // newline handling consumes Enter first.
                      focusNode: _focusNode,
                      controller: _controller,
                      enabled: canInteract,
                      // Grow with the content: starts at one line, expands up
                      // to 6 then scrolls internally. On a touch soft-keyboard
                      // Enter inserts a newline; sending is via the composer
                      // button (hardware Enter sends — see _onComposerKey).
                      minLines: 1,
                      maxLines: 6,
                      keyboardType: TextInputType.multiline,
                      textInputAction: TextInputAction.newline,
                      style: TextStyle(
                        fontFamily: kMonoFamily,
                        fontSize: 13,
                        color: colors.text,
                      ),
                      cursorColor: colors.accent,
                      decoration: InputDecoration(
                        hintText: widget.disabled
                            ? 'Offline…'
                            : widget.streaming
                            ? 'Steer current response…'
                            : hasImage
                            ? 'Add a caption…'
                            : 'Send a message…',
                        hintStyle: TextStyle(
                          color: colors.muted,
                          fontFamily: kMonoFamily,
                        ),
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 14,
                          vertical: 10,
                        ),
                        filled: true,
                        fillColor: colors.inputFill,
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(19),
                          borderSide: BorderSide(color: colors.border),
                        ),
                        enabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(19),
                          borderSide: BorderSide(color: colors.border),
                        ),
                        disabledBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(19),
                          borderSide: BorderSide(
                            color: colors.border.withValues(alpha: 0.5),
                          ),
                        ),
                        focusedBorder: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(19),
                          borderSide: BorderSide(
                            color: colors.accent,
                            width: 1.2,
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  _ComposerActionButton(
                    streaming: widget.streaming,
                    hasContent: hasContent,
                    disabled: widget.disabled,
                    onSendText: _submit,
                    onCancel: widget.onCancel,
                    onStartAudio: widget.onStartAudio,
                    voiceEnabled: widget.voice != null,
                    voiceUnsupported: voiceUnsupported,
                    onVoiceLongPressStart: _onVoiceStart,
                    onVoiceLongPressMoveUpdate: _onVoiceMove,
                    onVoiceLongPressEnd: _onVoiceEnd,
                    onVoiceTap: _onVoiceTap,
                  ),
                  if (showInlineStop) ...[
                    const SizedBox(width: 8),
                    _InlineStopButton(onTap: widget.onCancel!),
                  ],
                ],
              ),
            ],
          ),
          // Recording strip — overlays the row (decision #11) while the mic's
          // GestureDetector stays mounted underneath so the same long-press
          // keeps feeding move/end events across the swap. IgnorePointer so
          // the overlay never steals the in-flight gesture.
          if (showStrip)
            Positioned.fill(
              child: IgnorePointer(
                child: ColoredBox(
                  color: colors.bg,
                  child: Center(
                    child: recording
                        ? RecordingStrip(
                            level: voiceState.level,
                            elapsed: voiceState.elapsed,
                            maxDuration:
                                widget.voice?.maxDuration ??
                                const Duration(seconds: 60),
                            cancelArmed: _cancelArmed,
                          )
                        : const _TranscribingStrip(),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// Shows the message committed for auto-send after the current turn ends.
/// Tapping pulls it back into the composer for edit and cancels the pending
/// auto-send; X drops it.
class _QueuedMessagePreview extends StatelessWidget {
  const _QueuedMessagePreview({
    required this.text,
    required this.editable,
    this.onTap,
    this.onClear,
  });

  final String text;
  final bool editable;
  final VoidCallback? onTap;
  final VoidCallback? onClear;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.only(left: 4, right: 4, bottom: 10),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          key: const Key('input-bar-queued-preview'),
          onTap: onTap,
          borderRadius: BorderRadius.circular(14),
          child: Container(
            width: double.infinity,
            padding: const EdgeInsets.fromLTRB(12, 9, 8, 9),
            decoration: BoxDecoration(
              color: colors.accent.withValues(alpha: 0.10),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.accent.withValues(alpha: 0.35)),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Icon(
                    LucideIcons.messageCircle,
                    size: 15,
                    color: colors.accent,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        editable ? 'Queued. Tap to edit.' : 'Queued follow-up.',
                        style: TextStyle(
                          color: colors.accent,
                          fontFamily: kMonoFamily,
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        text,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: colors.text,
                          fontFamily: kMonoFamily,
                          fontSize: 12,
                          height: 1.25,
                        ),
                      ),
                    ],
                  ),
                ),
                if (onClear != null) ...[
                  const SizedBox(width: 6),
                  SizedBox(
                    width: 28,
                    height: 28,
                    child: IconButton(
                      key: const Key('input-bar-clear-queued'),
                      tooltip: 'Clear queued message',
                      padding: EdgeInsets.zero,
                      iconSize: 16,
                      splashRadius: 16,
                      onPressed: onClear,
                      icon: Icon(LucideIcons.x, color: colors.muted2),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Compact Stop affordance shown beside Send while steering text is typed.
class _InlineStopButton extends StatelessWidget {
  const _InlineStopButton({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return GestureDetector(
      key: const Key('input-bar-inline-stop'),
      onTap: onTap,
      child: Container(
        width: 38,
        height: 38,
        decoration: BoxDecoration(
          color: colors.error.withValues(alpha: 0.14),
          borderRadius: BorderRadius.circular(19),
          border: Border.all(color: colors.error.withValues(alpha: 0.55)),
        ),
        child: Icon(LucideIcons.square600, color: colors.error, size: 18),
      ),
    );
  }
}

/// Plan/30 — the attach (paperclip) button. Always visible; greyed + inert
/// when [enabled] is false (offline/streaming, a text-only model #9, or an
/// image is already attached).
class _AttachButton extends StatelessWidget {
  const _AttachButton({required this.enabled, required this.onTap});

  final bool enabled;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 32,
      height: 32,
      child: IconButton(
        key: const Key('input-bar-attach'),
        padding: EdgeInsets.zero,
        iconSize: 18,
        splashRadius: 18,
        tooltip: 'Attach image',
        icon: Icon(
          LucideIcons.paperclip,
          color: enabled
              ? context.colors.muted2
              : context.colors.muted.withValues(alpha: 0.35),
        ),
        onPressed: enabled ? onTap : null,
      ),
    );
  }
}

/// Plan/30 — the composer image preview: a rounded thumbnail with an "X" to
/// discard before sending (decision #4).
class _AttachmentPreview extends StatelessWidget {
  const _AttachmentPreview({required this.image, required this.onRemove});

  final PickedImage image;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    return Padding(
      key: const Key('attach-preview'),
      padding: const EdgeInsets.only(left: 4, bottom: 10),
      child: SizedBox(
        width: 84,
        height: 84,
        child: Stack(
          clipBehavior: Clip.none,
          children: [
            ClipRRect(
              borderRadius: BorderRadius.circular(10),
              child: Image.memory(
                image.bytes,
                width: 72,
                height: 72,
                fit: BoxFit.cover,
                gaplessPlayback: true,
              ),
            ),
            Positioned(
              top: -4,
              right: 8,
              child: GestureDetector(
                key: const Key('attach-remove'),
                onTap: onRemove,
                child: Container(
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.75),
                    shape: BoxShape.circle,
                    border: Border.all(color: context.colors.border),
                  ),
                  padding: const EdgeInsets.all(3),
                  child: Icon(
                    LucideIcons.x,
                    size: 13,
                    color: context.colors.text,
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TranscribingStrip extends StatelessWidget {
  const _TranscribingStrip();

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Row(
      key: const Key('transcribing-strip'),
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        SizedBox(
          width: 13,
          height: 13,
          child: CircularProgressIndicator(
            strokeWidth: 2,
            color: colors.accent,
          ),
        ),
        const SizedBox(width: 10),
        Text(
          'transcribing…',
          style: TextStyle(
            fontFamily: kMonoFamily,
            fontSize: 12,
            color: colors.muted2,
          ),
        ),
      ],
    );
  }
}

class _QuickActionsButton extends StatefulWidget {
  const _QuickActionsButton({required this.show, required this.onPressed});

  final bool show;
  final VoidCallback? onPressed;

  @override
  State<_QuickActionsButton> createState() => _QuickActionsButtonState();
}

class _QuickActionsButtonState extends State<_QuickActionsButton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;
  late final Animation<double> _sizeFactor;
  late final Animation<double> _fade;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 320),
      value: widget.show ? 1.0 : 0.0,
    );
    // Timeline (forward = appear): first grow [0.0–0.5], then fade in [0.5–1.0].
    // On reverse (disappear) the order flips → fade out first, then shrink.
    _sizeFactor = CurvedAnimation(
      parent: _controller,
      curve: const Interval(0.0, 0.5, curve: Curves.easeInOut),
    );
    _fade = CurvedAnimation(
      parent: _controller,
      curve: const Interval(0.5, 1.0, curve: Curves.easeInOut),
    );
  }

  @override
  void didUpdateWidget(covariant _QuickActionsButton old) {
    super.didUpdateWidget(old);
    if (widget.show == old.show) return;
    if (widget.show) {
      _controller.forward();
    } else {
      _controller.reverse();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return SizeTransition(
      sizeFactor: _sizeFactor,
      axis: Axis.horizontal,
      // -1.0 = start (centerLeft) — `alignment:` only exists on Flutter
      // ≥3.44 and breaks the 3.41 CI toolchain; drop the ignore once CI
      // moves to ≥3.44.
      // ignore: deprecated_member_use
      axisAlignment: -1.0,
      child: FadeTransition(
        opacity: _fade,
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            SizedBox(
              width: 32,
              height: 32,
              child: IconButton(
                key: const Key('input-bar-quick-actions'),
                padding: EdgeInsets.zero,
                iconSize: 18,
                splashRadius: 18,
                tooltip: 'Quick actions',
                icon: Icon(
                  LucideIcons.slidersHorizontal,
                  color: context.colors.muted,
                ),
                onPressed: widget.onPressed,
              ),
            ),
            const SizedBox(width: 6),
          ],
        ),
      ),
    );
  }
}

enum _ComposerMode { sendAudio, sendText, cancel }

class _ComposerActionButton extends StatelessWidget {
  const _ComposerActionButton({
    required this.streaming,
    required this.hasContent,
    required this.disabled,
    required this.onSendText,
    required this.onCancel,
    required this.onStartAudio,
    required this.voiceEnabled,
    required this.voiceUnsupported,
    required this.onVoiceLongPressStart,
    required this.onVoiceLongPressMoveUpdate,
    required this.onVoiceLongPressEnd,
    required this.onVoiceTap,
  });

  final bool streaming;

  /// Text typed OR an image attached → the button is "send" (decision #6).
  final bool hasContent;
  final bool disabled;
  final VoidCallback onSendText;
  final VoidCallback? onCancel;
  final VoidCallback? onStartAudio;

  // Plan/29 voice wiring.
  final bool voiceEnabled;
  final bool voiceUnsupported;
  final VoidCallback onVoiceLongPressStart;
  final void Function(LongPressMoveUpdateDetails) onVoiceLongPressMoveUpdate;
  final VoidCallback onVoiceLongPressEnd;
  final VoidCallback onVoiceTap;

  _ComposerMode get _mode {
    if (streaming && !hasContent) return _ComposerMode.cancel;
    if (hasContent) return _ComposerMode.sendText;
    return _ComposerMode.sendAudio;
  }

  IconData get _icon {
    switch (_mode) {
      case _ComposerMode.cancel:
        return LucideIcons.square600;
      case _ComposerMode.sendText:
        return LucideIcons.send600;
      case _ComposerMode.sendAudio:
        return LucideIcons.mic600;
    }
  }

  VoidCallback? _resolveTap() {
    switch (_mode) {
      case _ComposerMode.cancel:
        return onCancel;
      case _ComposerMode.sendText:
        return disabled ? null : onSendText;
      case _ComposerMode.sendAudio:
        return disabled ? null : onStartAudio;
    }
  }

  @override
  Widget build(BuildContext context) {
    // Decision #9 edge — no on-device recognition anywhere: hide the mic so
    // the empty field shows just the attach placeholder (dictate via keyboard).
    if (_mode == _ComposerMode.sendAudio && voiceUnsupported) {
      return const SizedBox.shrink();
    }

    // Hold-to-talk mic (decision #4): long-press records, slide cancels,
    // release transcribes. A plain tap surfaces the "hold to talk" hint.
    if (_mode == _ComposerMode.sendAudio && voiceEnabled) {
      return GestureDetector(
        onTap: disabled ? null : onVoiceTap,
        onLongPressStart: disabled ? null : (_) => onVoiceLongPressStart(),
        onLongPressMoveUpdate: disabled ? null : onVoiceLongPressMoveUpdate,
        onLongPressEnd: disabled ? null : (_) => onVoiceLongPressEnd(),
        child: _button(context),
      );
    }

    return GestureDetector(
      key: const Key('input-bar-action'),
      onTap: _resolveTap(),
      child: _button(context),
    );
  }

  Widget _button(BuildContext context) {
    final colors = context.colors;
    final visualEnabled = !disabled;
    return AnimatedContainer(
      duration: const Duration(milliseconds: 200),
      width: 38,
      height: 38,
      decoration: BoxDecoration(
        color: visualEnabled
            ? colors.accent
            : colors.muted.withValues(alpha: 0.3),
        borderRadius: BorderRadius.circular(19),
        boxShadow: visualEnabled
            ? [
                BoxShadow(
                  color: colors.accent.withValues(alpha: 0.33),
                  blurRadius: 16,
                ),
              ]
            : null,
      ),
      child: AnimatedSwitcher(
        duration: const Duration(milliseconds: 180),
        transitionBuilder: (child, anim) => FadeTransition(
          opacity: anim,
          child: ScaleTransition(scale: anim, child: child),
        ),
        child: Icon(
          _icon,
          key: ValueKey(_mode),
          color: visualEnabled ? colors.onAccent : colors.muted,
          size: 20,
        ),
      ),
    );
  }
}

/// Remote @-file suggestion popup. Rendered above the composer; tap a
/// row (or Tab/Enter on a hardware keyboard) to insert `@<path>`.
class _FileSuggestionPopup extends StatelessWidget {
  final List<FileSuggestion> suggestions;
  final int selectedIndex;
  final ValueChanged<FileSuggestion> onSelected;

  const _FileSuggestionPopup({
    required this.suggestions,
    required this.selectedIndex,
    required this.onSelected,
  });

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      decoration: BoxDecoration(
        color: colors.inputFill,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: colors.border),
      ),
      constraints: const BoxConstraints(maxHeight: 220),
      child: ListView.builder(
        shrinkWrap: true,
        padding: EdgeInsets.zero,
        itemCount: suggestions.length,
        itemBuilder: (context, i) {
          final s = suggestions[i];
          final selected = i == selectedIndex;
          return InkWell(
            onTap: () => onSelected(s),
            child: Container(
              color: selected ? colors.accent.withValues(alpha: 0.12) : null,
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: [
                  Icon(
                    s.isDir ? LucideIcons.folder : LucideIcons.file,
                    size: 16,
                    color: selected ? colors.accent : colors.muted,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      s.path,
                      style: TextStyle(
                        color: colors.text,
                        fontSize: 14,
                        fontWeight: selected ? FontWeight.w600 : FontWeight.normal,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
