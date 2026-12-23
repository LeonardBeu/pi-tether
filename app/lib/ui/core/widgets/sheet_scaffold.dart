import 'package:app/ui/core/themes/themes.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

/// Shared bottom-sheet chrome: drag handle, title row (back arrow, title,
/// trailing action), optional divider, safe-area + keyboard-inset padding.
///
/// The defaults reproduce the dominant chat-family style (36x4 handle,
/// 10/12 gaps, mono-12 muted title); call sites override only what their
/// sheet measured differently.
class SheetScaffold extends StatelessWidget {
  const SheetScaffold({
    super.key,
    required this.child,
    this.title,
    this.titleStyle,
    this.titlePadding,
    this.trailing,
    this.back = false,
    this.handleWidth = 36,
    this.topGap = 10,
    this.handleGap = 12,
    this.divider = false,
    this.scroll = false,
    this.safeArea = true,
    this.insets = true,
    this.maxHeight,
  });

  /// Sheet content below the title row (a single widget; wrap in a Column
  /// when stacking several).
  final Widget child;

  /// Title text rendered in the title row. Omit for chrome-less sheets
  /// (e.g. attach) that only carry the handle.
  final String? title;

  /// Overrides the default title style (dominant: mono 12, muted, ls 0.4).
  final TextStyle? titleStyle;

  /// Overrides the default title-row padding (dominant: LTRB(20, 8, 20, 10)).
  final EdgeInsetsGeometry? titlePadding;

  /// Widget pinned to the title row's trailing edge (e.g. a refresh button).
  final Widget? trailing;

  /// Shows a leading back arrow that pops the sheet (model-picker idiom).
  final bool back;

  /// Handle pill width. Dominant: 36 (paste-QR measures 40).
  final double handleWidth;

  /// Gap between the sheet top and the handle. Dominant: 10 (chat family);
  /// pairing sheets measure 12-16.
  final double topGap;

  /// Gap between the handle and the title row / content. Dominant: 12.
  final double handleGap;

  /// Draws a 1px [colors.border] divider under the title row.
  final bool divider;

  /// Scrolls the content when it overflows (title row stays pinned).
  final bool scroll;

  /// Wraps everything in [SafeArea] (top: false). The nickname editor
  /// sheet deliberately opts out.
  final bool safeArea;

  /// Adds [MediaQuery.viewInsets.bottom] padding so keyboards don't cover
  /// the sheet. The attach sheet (no text input) opts out.
  final bool insets;

  /// Constrains the whole sheet height (model picker: 78% of screen).
  final double? maxHeight;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final hasHeader = title != null || trailing != null || back;
    Widget sheet = Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        SizedBox(height: topGap),
        Container(
          width: handleWidth,
          height: 4,
          decoration: BoxDecoration(
            color: colors.border,
            borderRadius: BorderRadius.circular(2),
          ),
        ),
        SizedBox(height: handleGap),
        if (hasHeader) ...[
          _TitleRow(
            title: title,
            titleStyle: titleStyle,
            titlePadding: titlePadding,
            trailing: trailing,
            back: back,
          ),
          if (divider)
            Divider(color: colors.border, height: 1, thickness: 1),
        ],
        if (scroll)
          // SizedBox keeps the scroll view full-width even when the child
          // doesn't impose one (e.g. a bare sized box).
          Flexible(
            child: SizedBox(
              width: double.infinity,
              child: SingleChildScrollView(child: child),
            ),
          )
        else
          child,
      ],
    );
    if (maxHeight != null) {
      sheet = ConstrainedBox(
        constraints: BoxConstraints(maxHeight: maxHeight!),
        child: sheet,
      );
    }
    if (insets) {
      sheet = Padding(
        padding: EdgeInsets.only(
          bottom: MediaQuery.of(context).viewInsets.bottom,
        ),
        child: sheet,
      );
    }
    if (safeArea) {
      sheet = SafeArea(top: false, child: sheet);
    }
    return sheet;
  }
}

class _TitleRow extends StatelessWidget {
  const _TitleRow({
    this.title,
    this.titleStyle,
    this.titlePadding,
    this.trailing,
    this.back = false,
  });

  final String? title;
  final TextStyle? titleStyle;
  final EdgeInsetsGeometry? titlePadding;
  final Widget? trailing;
  final bool back;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final style =
        titleStyle ??
        TextStyle(
          fontFamily: kMonoFamily,
          fontSize: 12,
          color: colors.muted,
          letterSpacing: 0.4,
        );
    return Padding(
      padding: titlePadding ?? const EdgeInsets.fromLTRB(20, 8, 20, 10),
      child: Row(
        children: [
          if (back) ...[
            IconButton(
              icon: Icon(LucideIcons.arrowLeft, size: 18, color: colors.muted),
              onPressed: () => Navigator.of(context).pop(),
              tooltip: 'Back',
            ),
            const SizedBox(width: 4),
          ],
          Expanded(
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(title ?? '', style: style),
            ),
          ),
          if (trailing != null) trailing!,
        ],
      ),
    );
  }
}