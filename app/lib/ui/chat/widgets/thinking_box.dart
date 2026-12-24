import 'package:app/data/preferences/preferences.dart';
import 'package:app/ui/chat/widgets/agent_markdown.dart';
import 'package:app/ui/core/themes/themes.dart';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

// ---------------------------------------------------------------------------
// ThinkingBox — dimmed reasoning box attached to an assistant turn (plan/73)
// ---------------------------------------------------------------------------

/// The assistant's reasoning text, rendered as a dimmed markdown card. Tapping
/// the box toggles collapse. The default follows the
/// [Preferences.collapseThinking] setting (expanded unless the user turned
/// "Collapse thinking by default" on in Settings), so flipping the setting
/// live-updates every box the user has not tapped. A tap records a per-box
/// override that wins over the setting for this box only — the override is
/// ephemeral widget state, never persisted, so a re-sync re-applies the
/// setting.
class ThinkingBox extends StatefulWidget {
  final String text;
  const ThinkingBox({required this.text, super.key});

  @override
  State<ThinkingBox> createState() => _ThinkingBoxState();
}

class _ThinkingBoxState extends State<ThinkingBox> {
  /// Set by a tap; null = follow [Preferences.collapseThinking].
  bool? _override;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final typo = context.typo;
    final collapsed =
        _override ?? context.watch<Preferences>().collapseThinking;
    return Align(
      alignment: Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: GestureDetector(
          key: const Key('thinking-box'),
          // Opaque so taps land on the padding/empty area too.
          behavior: HitTestBehavior.opaque,
          onTap: () => setState(() => _override = !collapsed),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: BoxDecoration(
              color: colors.surface,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: colors.border),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        'thinking',
                        style: typo.monoSmall.copyWith(
                          color: colors.muted2,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    Text(
                      collapsed ? '▸' : '▾',
                      style: typo.monoSmall.copyWith(color: colors.muted2),
                    ),
                  ],
                ),
                if (!collapsed) ...[
                  const SizedBox(height: 4),
                  // Dimmed markdown (same renderer as AssistantBubble).
                  // Opacity ~0.6 on the whole card == dimmed onSurface; the
                  // mono 12.5 body is already the app's smaller chat font.
                  // NOT selectable: a selection gesture would swallow the tap
                  // that toggles collapse.
                  Opacity(
                    opacity: 0.6,
                    child: AgentMarkdown(
                      widget.text,
                      key: const Key('thinking-content'),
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
