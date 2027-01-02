import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'theme.dart';
import 'widgets.dart';

/// A box that suggests matches while the customer types.
class SuggestField<T extends Object> extends StatefulWidget {
  const SuggestField({
    super.key, required this.label, required this.search, required this.show, required this.onChanged, this.detail, this.initial, this.initialText = '',
    this.acceptsText = false, this.minimum = 2, this.isForSeveral = false, this.validator,
  });

  final String label;
  final Future<List<T>> Function(String text) search;
  final String Function(T) show;
  final String Function(T)? detail;

  /// The chosen match, or null with whatever has been typed.
  final void Function(T? chosen, String text) onChanged;
  /// The match already chosen, when coming back to a form.
  final T? initial;
  final String initialText;

  /// Whether words that match nothing in the list will do.
  final bool acceptsText;

  /// How many letters it takes to start suggesting.
  final int minimum;

  /// Whether the box is emptied after each choice, for the next one.
  final bool isForSeveral;

  /// In place of asking for a choice.
  final String? Function()? validator;

  @override
  State<SuggestField<T>> createState() => _SuggestFieldState<T>();
}

class _SuggestFieldState<T extends Object> extends State<SuggestField<T>> {
  late T? _chosen = widget.initial;
  String _latest = '';

  void _changed(String text) {
    if (_chosen case final chosen? when widget.show(chosen) == text) return;
    _chosen = null;
    widget.onChanged(null, text);
  }

  Future<List<T>> _search(TextEditingValue value) async {
    final text = value.text.trim();
    _latest = text;
    if (text.length < widget.minimum || (_chosen != null && widget.show(_chosen!) == text)) return const [];
    await Future<void>.delayed(const Duration(milliseconds: 250));
    if (_latest != text) return const [];
    try {
      return await widget.search(text);
    } on ApiFailure {
      return const [];
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return LayoutBuilder(builder: (context, size) => Autocomplete<T>(
          displayStringForOption: widget.isForSeveral ? (_) => '' : widget.show, optionsBuilder: _search, initialValue: TextEditingValue(text: _chosen == null ? widget.initialText : widget.show(_chosen!)),
          onSelected: (chosen) {
            if (widget.isForSeveral) { _latest = ''; } else { _chosen = chosen; }
            widget.onChanged(chosen, widget.show(chosen));
          },
          fieldViewBuilder: (context, controller, focus, submit) => Labelled(
            label: widget.label,
            child: TextFormField(
              controller: controller, focusNode: focus, autocorrect: false, enableSuggestions: false, onChanged: _changed,
              onFieldSubmitted: (_) => _chosen == null ? submit() : null,
              validator: widget.validator != null ? (_) => widget.validator!() : (value) => (value ?? '').trim().isEmpty ? texts.errorRequired : _chosen == null && !widget.acceptsText ? texts.errorChoose : null,
            ),
          ),
          // The last suggestions are kept, and would show again when coming back to a box that is filled in.
          optionsViewBuilder: (context, choose, options) => _chosen != null || _latest.isEmpty ? const SizedBox.shrink() : Align(
            alignment: AlignmentDirectional.topStart,
            child: Material(
              color: Brand.white, clipBehavior: Clip.antiAlias, elevation: 0,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14), side: Brand.border),
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: size.maxWidth, maxHeight: 300),
                child: PageScroll(child: Column(mainAxisSize: MainAxisSize.min, children: [
                  for (final (index, option) in options.indexed)
                    ListTile(
                      selected: AutocompleteHighlightedOption.of(context) == index, selectedTileColor: Brand.skyLight, selectedColor: Brand.ink,
                      title: Text(widget.show(option)), subtitle: widget.detail == null ? null : Text(widget.detail!(option), style: context.type.bodySmall),
                      onTap: () => choose(option),
                    ),
                ])),
              ),
            ),
          ),
        ));
  }
}

/// A button that shows what was picked, and says when nothing was.
class PickField<T extends Object> extends StatelessWidget {
  const PickField({
    super.key, required this.label, required this.empty, required this.value, required this.show, required this.pick, required this.onPicked, this.error,
  });

  final String label;
  final String empty;
  final T? value;
  final String Function(T) show;
  final Future<T?> Function() pick;
  final ValueChanged<T> onPicked;
  /// Why it cannot stay empty. Null when it can.
  final String? error;

  @override
  Widget build(BuildContext context) => FormField<T>(
        validator: (_) => value == null ? error : null,
        builder: (field) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          ExcludeSemantics(child: Text(label, style: context.type.titleSmall)), const SizedBox(height: 6),
          Semantics(
            label: label,
            child: OutlinedButton.icon(
              style: OutlinedButton.styleFrom(
                minimumSize: const Size(48, 56), alignment: AlignmentDirectional.centerStart, padding: context.isWide ? null : const EdgeInsets.symmetric(horizontal: 14)),
              onPressed: () async {
                final picked = await pick();
                if (picked != null) onPicked(picked);
              },
              icon: const Icon(Icons.calendar_today_outlined, size: 19), label: FittedBox(fit: BoxFit.scaleDown, child: Text(value == null ? empty : show(value!))),
            ),
          ),
          if (error case final error? when field.hasError && value == null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Semantics(liveRegion: true, child: Text(error, style: context.font(15, weight: 650, color: Brand.error))),
            ),
        ]),
      );
}

class ChoiceField<T extends Object> extends StatelessWidget {
  const ChoiceField({super.key, required this.label, required this.options, required this.value, required this.onChanged, this.focus, this.error, this.isEnabled = true});

  final String label;
  final Map<T, String> options;
  final T? value;
  final ValueChanged<T> onChanged;
  final FocusNode? focus;

  /// Why there is no value, when it is not that nobody chose one yet.
  final String? error;
  final bool isEnabled;

  @override
  Widget build(BuildContext context) => Labelled(
        label: label,
        child: DropdownButtonFormField<T>(
          focusNode: focus, initialValue: value, isExpanded: true, borderRadius: BorderRadius.circular(14), dropdownColor: Brand.white,
          // Next to another field on a phone, a long name gets smaller rather than being cut off.
          selectedItemBuilder: (_) => [
            for (final name in options.values) FittedBox(fit: BoxFit.scaleDown, alignment: AlignmentDirectional.centerStart, child: Text(name)),
          ],
          items: [for (final MapEntry(:key, value: name) in options.entries) DropdownMenuItem(value: key, child: Text(name, overflow: TextOverflow.ellipsis))],
          onChanged: isEnabled ? (next) => next == null ? null : onChanged(next) : null,
          validator: (chosen) => chosen == null ? error ?? context.texts.errorRequired : null,
        ),
      );
}

/// A tick box drawn like the other fields of a form.
class TickField extends StatelessWidget {
  const TickField({super.key, required this.label, required this.value, required this.onChanged});

  final String label;
  final bool value;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) => CheckboxListTile(
        value: value, onChanged: (next) => onChanged(next ?? false), title: Text(label, style: context.font(17, weight: 800)),
        controlAffinity: ListTileControlAffinity.leading, activeColor: Brand.blue, tileColor: Brand.white, hoverColor: Brand.skyLight,
        contentPadding: const EdgeInsets.symmetric(horizontal: 4), horizontalTitleGap: 4, minTileHeight: 50,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14), side: Brand.border),
      );
}

/// A small number with a button on each side.
class CountField extends StatelessWidget {
  const CountField({super.key, required this.label, required this.value, required this.onChanged, this.least = 0, required this.most});

  final String label;
  final int value;
  final ValueChanged<int> onChanged;
  final int least;
  final int most;

  @override
  Widget build(BuildContext context) {
    Widget button(IconData icon, String tip, int next) => IconButton.outlined(
          tooltip: tip, icon: Icon(icon, size: 20), onPressed: next < least || next > most ? null : () => onChanged(next),
          style: IconButton.styleFrom(minimumSize: const Size(44, 44), foregroundColor: Brand.ink, backgroundColor: Brand.white, side: const BorderSide(color: Brand.outline, width: 2)),
        );
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(label, style: context.type.titleSmall), const SizedBox(height: 6),
      Row(children: [
        button(Icons.remove, context.texts.fewer(label), value - 1),
        SizedBox(
          width: 36,
          child: Semantics(
            label: label, value: '$value', child: ExcludeSemantics(child: Text('$value', textAlign: TextAlign.center, style: context.type.titleMedium)))),
        button(Icons.add, context.texts.more(label), value + 1),
      ]),
    ]);
  }
}

/// Puts fields side by side when there is room, and below each other when there is not.
class FieldRow extends StatelessWidget {
  const FieldRow(this.children, {super.key}) : least = 242, lineGap = _gap, align = WrapCrossAlignment.start;

  /// Two to a line on most phones, for short fields only. A count needs 132: two 48 wide touch areas and its number.
  const FieldRow.short(this.children, {super.key, this.align = WrapCrossAlignment.end}) : least = 132, lineGap = _gap;

  /// For boxes to tick, which have room above and below of their own.
  const FieldRow.ticks(this.children, {super.key}) : least = 242, lineGap = 0, align = WrapCrossAlignment.start;

  static const _gap = 18.0;

  final List<Widget> children;

  /// The narrowest a field may be.
  final double least;

  /// Between one line and the next.
  final double lineGap;
  final WrapCrossAlignment align;

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (context, size) {
        final columns = ((size.maxWidth + _gap) / (least + _gap)).floor().clamp(1, children.length);
        return Wrap(spacing: _gap, runSpacing: lineGap, crossAxisAlignment: align, children: [
          for (final child in children) SizedBox(width: (size.maxWidth - _gap * (columns - 1)) / columns, child: child),
        ]);
      });
}
