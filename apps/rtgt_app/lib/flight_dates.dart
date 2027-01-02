import 'package:intl/intl.dart' show NumberFormat;
import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'theme.dart';
import 'widgets.dart';

/// The lowest price for everybody, or none for these days.
typedef DatePrice = ({DateTime leaves, DateTime? returns, Money? total});

extension FlightDatesApi on Api {
  Future<List<DatePrice>> datePrices(FlightAsk ask) async {
    final json = await post('v1/search/flights/dates', flightSearch(ask)) as Json;
    return [
      for (final each in (json['prices'] as List).cast<Json>())
        (
          leaves: DateTime.parse(each['departureDate'] as String), returns: each['returnDate'] == null ? null : DateTime.parse(each['returnDate'] as String),
          total: each['total'] == null ? null : Money(json['currency'] as String, (each['total'] as num).toDouble()),
        ),
    ];
  }
}

/// The lowest price for each day around a search. Choosing other days only searches again.
class FlightDates extends StatefulWidget {
  const FlightDates(this.asked, {super.key, required this.bookable, required this.onSearch});

  final FlightAsk asked;
  /// The first and the last day that the search form takes. The supplier may have later ones.
  final (DateTime, DateTime) bookable;
  final void Function(DateTime leaves, DateTime? returns) onSearch;

  @override
  State<FlightDates> createState() => _FlightDatesState();
}

class _FlightDatesState extends State<FlightDates> with Sending {
  List<DatePrice>? _prices;
  late DateTime _leaves = widget.asked.leaves;
  late DateTime? _returns = widget.asked.returns;

  Future<void> _load() => send(checksForm: false, () async {
        final prices = await context.session.api.datePrices(widget.asked);
        final (first, last) = widget.bookable;
        bool isBookable(DateTime day) => !day.isBefore(first) && !day.isAfter(last);
        if (mounted) setState(() => _prices = [for (final each in prices) if (isBookable(each.leaves) && isBookable(each.returns ?? each.leaves)) each]);
      });

  Money? _lowest(Iterable<DatePrice> prices) => prices.map((each) => each.total).nonNulls.fold<Money?>(null, (low, each) => low == null || each.amount < low.amount ? each : low);

  Widget _days(String label, Map<DateTime, Money?> days, DateTime? chosen, ValueChanged<DateTime> onChosen) => Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
        Text(label, style: context.font(16, weight: 650)),
        Wrap(spacing: 8, runSpacing: 8, children: [
          for (final MapEntry(key: day, value: total) in days.entries)
            Semantics(
              selected: day == chosen,
              child: OutlinedButton(
                onPressed: total == null ? null : () => onChosen(day),
                style: OutlinedButton.styleFrom(backgroundColor: day == chosen ? Brand.sun : Brand.white, padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8)),
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  Text(shortDate(context, day, withWeekday: true)), Text(total == null ? context.texts.noPrice : _whole(total), style: context.font(15)),
                ]),
              ),
            ),
        ]),
      ]);

  /// Up to the next whole unit, because it is only a hint and should not look lower than it is.
  String _whole(Money money) => ownDirection(context, '${money.currency} ${NumberFormat.decimalPattern(Localizations.localeOf(context).toLanguageTag()).format(money.amount.ceil())}');

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final prices = _prices;
    if (prices == null) {
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        ErrorNote(error),
        OutlinedButton.icon(onPressed: isBusy ? null : _load, icon: const Icon(Icons.calendar_month_outlined, size: 20), label: Text(texts.nearbyDates)),
      ]);
    }
    final (:adults, :children, :infants, :returns, :leaves, from: _, to: _, cabin: _) = widget.asked;
    final outward = {for (final each in prices) each.leaves: _lowest(prices.where((other) => other.leaves == each.leaves))};
    final homeward = {for (final each in prices) if (each.leaves == _leaves && each.returns != null) each.returns!: each.total};
    final chosen = prices.where((each) => each.leaves == _leaves && each.returns == _returns).firstOrNull;
    final party = [texts.adultCount(adults), if (children > 0) texts.childCount(children), if (infants > 0) texts.infantCount(infants)].join(', ');
    return Panel(
      child: SizedBox(
        width: double.infinity,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
          Heading(texts.nearbyDates, style: context.type.titleLarge),
          if (_lowest(prices) == null) Text(texts.noDatePrices) else ...[
            Text(texts.datePricesFor(party), style: context.font(16, color: Brand.muted)),
            _days(texts.departureDate, outward, _leaves, (day) => setState(() {
                  _leaves = day;
                  // Days that do not go together are not kept.
                  if (!prices.any((each) => each.leaves == day && each.returns == _returns && each.total != null)) _returns = null;
                })),
            if (returns != null) _days(texts.returnDate, homeward, _returns, (day) => setState(() => _returns = day)),
            if (chosen?.total != null && (_leaves != leaves || _returns != returns))
              SunButton(label: texts.searchTheseDates, icon: Icons.search, onPressed: () => widget.onSearch(_leaves, _returns)),
          ],
        ]),
      ),
    );
  }
}
