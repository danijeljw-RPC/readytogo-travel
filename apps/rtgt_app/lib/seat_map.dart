import 'dart:math';

import 'package:material_ui/material_ui.dart';

import 'booking.dart';
import 'extras.dart';
import 'fields.dart';
import 'l10n/app_localizations.dart';
import 'preferences.dart';
import 'theme.dart';
import 'widgets.dart';

/// The rows and columns of one flight's seats, read only from the seats that the airline lists.
class SeatPlan {
  SeatPlan(Iterable<OfferedExtra> seats) {
    final counts = <String, Map<String, int>>{};
    final counted = <String>{};
    for (final extra in seats) {
      final seat = extra.seat!;
      (_places[(seat.row, seat.column)] ??= []).add(extra);
      if (!counted.add(seat.number)) continue;
      final positions = counts[seat.column] ??= {};
      if (seat.position case final position?) positions[position] = (positions[position] ?? 0) + 1;
    }
    rows = {for (final (row, _) in _places.keys) row}.toList()..sort();
    columns = counts.keys.toList()..sort((a, b) => a.length == b.length ? a.compareTo(b) : a.length - b.length);
    bool isAisle(String column) {
      final positions = counts[column]!;
      return positions.isNotEmpty && (positions.entries.toList()..sort((a, b) => b.value - a.value)).first.key == 'Aisle';
    }
    for (var index = 1; index < columns.length; index++) {
      if (isAisle(columns[index - 1]) && isAisle(columns[index])) _gaps.add(index);
    }
    // Nothing says where the aisle is, so it is drawn in the middle, as the supplier's own map does.
    if (_gaps.isEmpty && columns.length > 1) _gaps.add(columns.length ~/ 2);
  }

  final _places = <(int, String), List<OfferedExtra>>{};
  final _gaps = <int>{};
  late final List<int> rows;
  late final List<String> columns;

  bool hasAisleBefore(int column) => _gaps.contains(column);

  /// The same seat can be listed once for adults and once for children. Null where the airline lists none.
  List<OfferedExtra>? at(int row, String column) => _places[(row, column)];
  bool isExitRow(int row) => columns.any((column) => at(row, column)?.first.seat!.type == 'ExitRow');
}

String seatTypeName(Texts texts, String type) => switch (type) { 'ExitRow' => texts.exitRow, 'ExtraLegroom' => texts.extraLegroom, _ => texts.standardSeat };

/// Such as "3A, window, extra legroom, AUD 52.80".
String seatText(BuildContext context, OfferedExtra extra, String currency) {
  final texts = context.texts;
  final seat = extra.seat!;
  final position = switch (seat.position) { 'Window' => texts.seatWindow, 'Middle' => texts.seatMiddle, 'Aisle' => texts.seatAisle, _ => null };
  return [
    seat.number, ?position, if (seat.type != 'Standard') seatTypeName(texts, seat.type), extra.amount == 0 ? texts.free : moneyText(context, Money(currency, extra.amount!)),
  ].join(' · ');
}

/// "Sam Taylor" as "ST".
String initialsOf(String name) {
  final words = name.split(' ').where((word) => word.isNotEmpty).toList();
  return [words.firstOrNull, if (words.length > 1) words.last].nonNulls.map((word) => word.characters.first.toUpperCase()).join();
}

const _colours = {'Standard': Brand.skyLight, 'ExtraLegroom': Brand.okPale, 'ExitRow': Brand.cautionPale};

/// Chooses seats on one flight, on a map or from a list. [seats] has those of this flight, and [chosen] who sits where by traveller.
class SeatChooser extends StatefulWidget {
  const SeatChooser({super.key, required this.seats, required this.travellers, required this.names, required this.chosen, required this.currency, required this.onChanged});

  final List<OfferedExtra> seats;
  final List<ExtraTraveller> travellers;
  final Map<String, String> names;
  final Map<String, OfferedExtra> chosen;
  final String currency;

  /// With null when the traveller gives the seat back.
  final void Function(ExtraTraveller traveller, OfferedExtra? seat) onChanged;

  @override
  State<SeatChooser> createState() => _SeatChooserState();
}

class _SeatChooserState extends State<SeatChooser> {
  late SeatPlan _plan = SeatPlan(widget.seats);
  final _down = ScrollController();
  final _across = ScrollController();
  bool _isList = false;
  int _current = 0;
  Map<String, Preferences> _saved = const {};

  static const _cell = 46.0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      final saved = await context.session.api.preferencesOrNone();
      if (mounted) setState(() => _saved = saved);
    });
  }

  /// Only marked. Choosing it, and paying for it, is up to the customer.
  bool _isPreferred(OfferedExtra seat, ExtraTraveller traveller) => seat.seat!.position != null && seat.seat!.position == _saved[traveller.id]?.seat;

  @override
  void didUpdateWidget(SeatChooser old) {
    super.didUpdateWidget(old);
    if (!identical(old.seats, widget.seats)) _plan = SeatPlan(widget.seats);
    _current = min(_current, widget.travellers.length - 1);
  }

  @override
  void dispose() {
    _down.dispose();
    _across.dispose();
    super.dispose();
  }

  /// Who else has this seat.
  String? _sitterOf(String number, ExtraTraveller traveller) =>
      widget.chosen.entries.where((entry) => entry.key != traveller.id && entry.value.seat!.number == number).firstOrNull?.key;

  void _take(ExtraTraveller traveller, OfferedExtra seat) {
    final isSame = widget.chosen[traveller.id]?.id == seat.id;
    widget.onChanged(traveller, isSame ? null : seat);
    // On to the next one without a seat.
    final next = isSame ? -1 : widget.travellers.indexWhere((other) => other.id != traveller.id && !widget.chosen.containsKey(other.id));
    if (next >= 0) setState(() => _current = next);
  }

  Widget _place(ExtraTraveller traveller, int row, String column) {
    final texts = context.texts;
    final listed = _plan.at(row, column);
    final own = widget.chosen[traveller.id];
    final number = listed?.first.seat!.number ?? '$row$column';
    final sitter = listed == null ? null : _sitterOf(number, traveller);
    final seat = listed?.where((extra) => extra.isSold && OfferedExtras.suits(extra, traveller)).firstOrNull;
    final isOwn = own != null && own.seat!.number == number;
    final isFree = seat != null && sitter == null;
    final name = widget.names[isOwn ? traveller.id : sitter];
    final isPreferred = isFree && _isPreferred(seat, traveller);
    final what = isFree || isOwn ? [seatText(context, seat ?? own!, widget.currency), if (isPreferred) texts.preferredSeat].join(' · ') : number;
    return Padding(
      padding: const EdgeInsets.all(2),
      child: Semantics(
        button: true, enabled: isFree, selected: isOwn, label: [what, ?name, if (!isFree && name == null) texts.seatTaken].join(', '), excludeSemantics: true,
        onTap: isFree ? () => _take(traveller, seat) : null,
        child: Tooltip(
          message: [what, ?name].join(' · '), excludeFromSemantics: true,
          child: Material(
            color: isOwn ? Brand.sun : name != null ? Brand.whiteShade : isFree ? _colours[seat.seat!.type] : Brand.white,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(10), side: BorderSide(color: isFree || name != null ? Brand.outline : Brand.whiteShade, width: isOwn ? 3 : 1.5)),
            child: InkWell(
              key: ValueKey('seat $number'), customBorder: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)), onTap: isFree ? () => _take(traveller, seat) : null,
              child: SizedBox.square(
                dimension: _cell - 4,
                child: Center(
                  child: name != null ? Text(initialsOf(name), style: context.font(15, weight: 800))
                    : isPreferred ? const Icon(Icons.star, size: 16) : isFree ? null : const Icon(Icons.close, size: 16, color: Brand.muted)),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _label(String text) => SizedBox(width: 34, child: Text(text, textAlign: TextAlign.center, style: context.font(15, color: Brand.muted)));

  Widget _map(ExtraTraveller traveller) => ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 470),
        child: Scrollbar(
          controller: _down, thumbVisibility: true,
          child: SingleChildScrollView(
            controller: _down,
            child: Scrollbar(
              controller: _across,
              child: SingleChildScrollView(
                controller: _across, scrollDirection: Axis.horizontal, padding: const EdgeInsetsDirectional.only(end: 16, bottom: 10),
                // Column A is on the left in every language.
                child: Directionality(
                  textDirection: TextDirection.ltr,
                  child: Column(children: [
                    Row(children: [
                      _label(''),
                      for (final (index, column) in _plan.columns.indexed) ...[
                        if (_plan.hasAisleBefore(index)) const SizedBox(width: 26),
                        SizedBox(width: _cell, child: Text(column, textAlign: TextAlign.center, style: context.font(15, weight: 750))),
                      ],
                    ]),
                    for (final row in _plan.rows)
                      Row(children: [
                        _label('$row'),
                        for (final (index, column) in _plan.columns.indexed) ...[
                          if (_plan.hasAisleBefore(index)) SizedBox(width: 26, child: _plan.isExitRow(row) ? const Icon(Icons.exit_to_app, size: 16, color: Brand.caution) : null),
                          _place(traveller, row, column),
                        ],
                      ]),
                  ]),
                ),
              ),
            ),
          ),
        ),
      );

  /// One line for each kind of seat there is, with what it costs.
  Widget _legend(ExtraTraveller traveller) {
    final texts = context.texts;
    Widget item(Widget mark, String text) => Row(mainAxisSize: MainAxisSize.min, spacing: 8, children: [mark, Flexible(child: Text(text, style: context.font(16)))]);
    Widget box(Color color, [Widget? child]) => Container(
          width: 22, height: 22, alignment: Alignment.center, decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(6), border: Border.all(color: Brand.outline, width: 1.5)), child: child);
    String price(double amount) => amount == 0 ? texts.free : moneyText(context, Money(widget.currency, amount));
    return Wrap(spacing: 20, runSpacing: 8, children: [
      for (final MapEntry(key: type, value: color) in _colours.entries)
        if ([for (final seat in widget.seats) if (seat.seat!.type == type && seat.isSold && OfferedExtras.suits(seat, traveller)) seat.amount!] case final prices when prices.isNotEmpty)
          item(box(color), [seatTypeName(texts, type), {prices.reduce(min), prices.reduce(max)}.map(price).join(' – ')].join(' · ')),
      if (widget.seats.any((seat) => seat.isSold && OfferedExtras.suits(seat, traveller) && _isPreferred(seat, traveller))) item(box(Brand.white, const Icon(Icons.star, size: 14)), texts.preferredSeat),
      item(box(Brand.white, const Icon(Icons.close, size: 14, color: Brand.muted)), texts.seatTaken),
    ]);
  }

  Widget _listFor(ExtraTraveller traveller) {
    final own = widget.chosen[traveller.id];
    final free = [
      for (final seat in widget.seats) if (seat.isSold && OfferedExtras.suits(seat, traveller) && _sitterOf(seat.seat!.number, traveller) == null) seat,
    ]..sort((a, b) => a.seat!.row == b.seat!.row ? a.seat!.column.compareTo(b.seat!.column) : a.seat!.row - b.seat!.row);
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: ChoiceField<String>(
        key: ValueKey((traveller.id, own?.id)), label: widget.names[traveller.id] ?? '', value: own?.id ?? '',
        options: {'': context.texts.noSeat, for (final seat in free) seat.id: [seatText(context, seat, widget.currency), if (_isPreferred(seat, traveller)) context.texts.preferredSeat].join(' · ')},
        onChanged: (id) => widget.onChanged(traveller, free.where((seat) => seat.id == id).firstOrNull)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final traveller = widget.travellers[_current];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      SegmentedButton<bool>(
        segments: [ButtonSegment(value: false, label: Text(texts.seatMap)), ButtonSegment(value: true, label: Text(texts.seatList))],
        selected: {_isList}, showSelectedIcon: false, onSelectionChanged: (chosen) => setState(() => _isList = chosen.single)),
      if (_isList) for (final each in widget.travellers) _listFor(each)
      else ...[
        const SizedBox(height: 14),
        Wrap(spacing: 10, runSpacing: 10, children: [
          for (final (index, each) in widget.travellers.indexed)
            ChoiceChip(
              label: Text([widget.names[each.id] ?? '', widget.chosen[each.id]?.seat!.number ?? '–'].join(' · ')), selected: index == _current, showCheckmark: false,
              materialTapTargetSize: MaterialTapTargetSize.padded, onSelected: (_) => setState(() => _current = index)),
        ]),
        const SizedBox(height: 14), _map(traveller), const SizedBox(height: 14), _legend(traveller),
        for (final each in widget.travellers)
          if (widget.chosen[each.id] case final own?)
            Padding(
              padding: const EdgeInsets.only(top: 14),
              child: Wrap(spacing: 14, crossAxisAlignment: WrapCrossAlignment.center, children: [
                Text([?widget.names[each.id], seatText(context, own, widget.currency)].join(' · '), style: context.type.titleMedium),
                TextButton(onPressed: () => widget.onChanged(each, null), child: Text(texts.remove)),
              ]),
            ),
      ],
      if (widget.chosen.length > 1)
        Padding(
          padding: const EdgeInsets.only(top: 14),
          child: Text([texts.seats, moneyText(context, Money(widget.currency, widget.chosen.values.fold(0, (sum, seat) => sum + seat.amount!)))].join(' · '), style: context.type.titleMedium)),
    ]);
  }
}
