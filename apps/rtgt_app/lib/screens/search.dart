import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show DateFormat;
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../fields.dart';
import '../theme.dart';
import '../widgets.dart';

/// Finds a stay or a flight for one trip.
class SearchPage extends StatelessWidget {
  const SearchPage({super.key, required this.tripId, required this.isFlight});

  final String tripId;
  final bool isFlight;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.backToTrip, () => context.go('/trips/$tripId')), const SizedBox(height: 12),
      Heading(isFlight ? texts.findFlight : texts.findStay, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 24),
      Loaded(load: () => context.session.api.trip(tripId), builder: (context, trip, _) => isFlight ? _FlightSearch(trip) : _StaySearch(trip)),
    ]);
  }
}

/// A trip's own dates, unless they have passed or cannot be booked yet.
DateTimeRange? _datesOf(Trip trip) {
  final (start, end) = (trip.start, trip.end);
  return start == null || end == null || !end.isAfter(start) || start.isBefore(_bookable().$1) || end.isAfter(_bookable().$2) ? null : DateTimeRange(start: start, end: end);
}

(DateTime, DateTime) _bookable() {
  final today = DateUtils.dateOnly(DateTime.now());
  return (today, today.add(const Duration(days: 330)));
}

class _Results extends StatelessWidget {
  const _Results({required this.isBusy, required this.count, required this.children});

  final bool isBusy;

  /// Null before the first search.
  final int? count;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => switch (count) {
        _ when isBusy => const Center(child: Padding(padding: EdgeInsets.all(48), child: CircularProgressIndicator())),
        null => const SizedBox.shrink(),
        0 => EmptyScene(scene: 'search', message: context.texts.noResults),
        _ => Column(crossAxisAlignment: CrossAxisAlignment.start, children: children),
      };
}

enum StaySort { price, stars, score }

/// In the chosen order. Equal ones keep the supplier's order, and an unknown rating goes last.
List<StayOffer> sortStays(Iterable<StayOffer> offers, StaySort sort) {
  final all = offers.indexed.toList();
  double rank(StayOffer offer) => switch (sort) {
        StaySort.price => offer.price.amount, StaySort.stars => -(offer.stars ?? 0), StaySort.score => -(offer.score ?? 0),
      };
  all.sort((a, b) => switch (rank(a.$2).compareTo(rank(b.$2))) { 0 => a.$1.compareTo(b.$1), final order => order });
  return [for (final (_, offer) in all) offer];
}

class _StaySearch extends StatefulWidget {
  const _StaySearch(this.trip);

  final Trip trip;

  @override
  State<_StaySearch> createState() => _StaySearchState();
}

class _StaySearchState extends State<_StaySearch> with Sending {
  late String _destination = widget.trip.destination ?? '';
  Place? _place;
  late DateTimeRange? _dates = _datesOf(widget.trip);
  int _adults = 1;
  int _rooms = 1;
  final _ages = <int>[];
  bool _isFreeOnly = false;
  bool _hasBreakfastOnly = false;
  StaySort _sort = StaySort.price;
  List<StayOffer>? _found;

  /// Who the results are for, whatever has been changed in the form since.
  ({int adults, int children}) _asked = (adults: 1, children: 0);

  Future<void> _search() => send(() async {
        final asked = (adults: _adults, children: _ages.length);
        final found = await context.session.api.searchStays(
          destination: _destination.trim(), placeId: _place?.id, from: _dates!.start, to: _dates!.end, adults: _adults, childAges: [..._ages], rooms: _rooms);
        if (mounted) setState(() { _found = found; _asked = asked; });
      });

  void _choose(StayOffer offer) => context.push('/trips/${widget.trip.id}/checkout',
      extra: Choice(offerId: offer.id, isFlight: false, title: offer.name, price: offer.price, adults: _asked.adults, children: _asked.children));

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final api = context.session.api;
    final shown = sortStays((_found ?? const []).where((offer) => (!_isFreeOnly || offer.freeUntil != null) && (!_hasBreakfastOnly || offer.hasBreakfast)), _sort);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Form(
        key: form,
        child: Panel(
          color: Brand.skyPale,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
            FieldRow([
              SuggestField<Place>(
                label: texts.whereTo, initialText: _destination, search: api.places, show: (place) => place.name, detail: (place) => place.region, acceptsText: true,
                onChanged: (place, text) { _place = place; _destination = text; }),
              PickField<DateTimeRange>(
                label: texts.stayDates, empty: texts.chooseDates, value: _dates, error: texts.errorDates, onPicked: (dates) => setState(() => _dates = dates),
                show: (dates) => tripDates(context, dates.start, dates.end),
                pick: () => showDateRangePicker(context: context, firstDate: _bookable().$1, lastDate: _bookable().$2, initialDateRange: _dates)),
            ]),
            FieldRow([
              CountField(label: texts.adults, value: _adults, least: 1, most: 8, onChanged: (value) => setState(() => _adults = value)),
              CountField(label: texts.children, value: _ages.length, most: 6, onChanged: (value) => setState(() => value > _ages.length ? _ages.add(8) : _ages.removeLast())),
              CountField(label: texts.rooms, value: _rooms, least: 1, most: 4, onChanged: (value) => setState(() => _rooms = value)),
            ]),
            if (_ages.isNotEmpty)
              FieldRow([
                for (final (index, age) in _ages.indexed)
                  ChoiceField<int>(
                    label: texts.childAge('${index + 1}'), value: age, options: {for (var years = 0; years < 18; years++) years: '$years'},
                    onChanged: (value) => setState(() => _ages[index] = value)),
              ]),
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ]),
        ),
      ),
      const SizedBox(height: 24), ErrorNote(error),
      _Results(isBusy: isBusy, count: _found?.length, children: [
        FieldRow([
          ChoiceField<StaySort>(
            label: texts.sortBy, value: _sort, onChanged: (value) => setState(() => _sort = value),
            options: {StaySort.price: texts.sortPrice, StaySort.stars: texts.sortStars, StaySort.score: texts.sortScore}),
          Column(children: [
            TickRow(label: texts.freeCancellationOnly, value: _isFreeOnly, onChanged: (value) => setState(() => _isFreeOnly = value)),
            TickRow(label: texts.breakfastOnly, value: _hasBreakfastOnly, onChanged: (value) => setState(() => _hasBreakfastOnly = value)),
          ]),
        ]),
        const SizedBox(height: 16),
        if (shown.isEmpty) Heading(texts.noResults, style: context.type.titleLarge),
        for (final offer in shown) Padding(padding: const EdgeInsets.only(bottom: 16), child: _StayCard(offer, onChoose: () => _choose(offer))),
      ]),
    ]);
  }
}

/// Our own address for a hotel's small picture, so no other site sees the customer. Null when it is not one we pass on.
Uri? pictureAddress(Uri base, String? image) {
  final found = Uri.tryParse(image ?? '');
  return found != null && found.host == 'static.cupid.travel' 
      ? base.resolve('/hotel-pictures${found.path.replaceFirst(RegExp(r'^/hotels/(?=[^/]+$)'), '/hotels/thumbnail/')}') : null;
}

class _StayCard extends StatelessWidget {
  const _StayCard(this.offer, {required this.onChoose});

  final StayOffer offer;
  final VoidCallback onChoose;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final board = offer.board.toLowerCase();
    final address = pictureAddress(context.session.api.base, offer.image);
    Widget placeholder() => const ColoredBox(color: Brand.skyLight, child: Center(child: Scene('hotel')));
    final picture = address == null ? placeholder() : Image.network('$address', fit: BoxFit.cover, excludeFromSemantics: true, errorBuilder: (_, _, _) => placeholder());
    final facts = [if (offer.stars case final stars? when stars > 0) texts.stars(stars.floor()), if (offer.score case final score? when score > 0) texts.guestScore('$score')];
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Heading(asWritten(context, offer.name), style: context.type.titleLarge),
      if (facts.isNotEmpty) Text(facts.join(' · '), style: context.font(16, color: Brand.muted)),
      if (offer.address case final address?) Text(asWritten(context, address), style: context.font(16, color: Brand.muted)),
      const SizedBox(height: 10),
      Text(asWritten(context, offer.room), style: context.font(17, weight: 650)),
      if (board != 'breakfast included') Text(board == 'room only' ? texts.roomOnly : ownDirection(context, offer.board)),
      const SizedBox(height: 10),
      Wrap(spacing: 8, runSpacing: 8, children: [
        if (offer.hasBreakfast) Tag.good(texts.breakfastIncluded, icon: Icons.free_breakfast_outlined),
        if (!offer.isRefundable) Tag.caution(texts.nonRefundable, icon: Icons.money_off)
        else if (offer.freeUntil case final until?)
          Tag.good(texts.freeCancellationUntil(dateText(context, until.toLocal())), icon: Icons.event_available)
        else Tag(texts.refundable, icon: Icons.currency_exchange, color: Brand.muted, fill: Brand.white),
      ]),
      if (offer.payAtProperty > 0) const SizedBox(height: 8),
      if (offer.payAtProperty > 0) Text(texts.payAtProperty(moneyText(context, Money(offer.price.currency, offer.payAtProperty))), style: context.font(16, color: Brand.muted)),
      const SizedBox(height: 14),
      _PriceRow(offer.price, name: offer.name, onChoose: onChoose),
    ]);
    return Panel(
      padding: EdgeInsets.zero,
      child: context.isWide
          // The words set the height, whatever the picture's shape.
          ? Stack(children: [
              PositionedDirectional(start: 0, top: 0, bottom: 0, width: 280, child: picture),
              Container(
                width: double.infinity, constraints: const BoxConstraints(minHeight: 200), padding: const EdgeInsetsDirectional.fromSTEB(300, 20, 20, 20), child: words),
            ])
          : Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              SizedBox(height: 180, child: picture), Padding(padding: const EdgeInsets.all(18), child: words),
            ]),
    );
  }
}

class _PriceRow extends StatelessWidget {
  const _PriceRow(this.price, {required this.name, required this.onChoose});

  final Money price;
  final String name;
  final VoidCallback onChoose;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 10, children: [
          Text(moneyText(context, price), style: context.type.headlineSmall),
          MergeSemantics(child: Semantics(label: name, child: SunButton(label: context.texts.choose, onPressed: onChoose))),
        ]),
      );
}

class _FlightSearch extends StatefulWidget {
  const _FlightSearch(this.trip);

  final Trip trip;

  @override
  State<_FlightSearch> createState() => _FlightSearchState();
}

class _FlightSearchState extends State<_FlightSearch> with Sending {
  Airport? _from;
  Airport? _to;
  late DateTime? _leaves = _datesOf(widget.trip)?.start;
  late DateTime? _returns = _datesOf(widget.trip)?.end;
  bool _isReturn = true;
  int _adults = 1;
  int _children = 0;
  int _infants = 0;
  String _cabin = 'Economy';
  bool _isDirectOnly = false;
  List<FlightOffer>? _found;

  /// What the results are for, whatever has been changed in the form since.
  ({bool isReturn, String to, int adults, int children, int infants}) _asked = (isReturn: false, to: '', adults: 1, children: 0, infants: 0);

  Future<void> _search() async {
    if (_from != null && _from?.code == _to?.code) return setState(() => error = context.texts.errorSameAirport);
    await send(() async {
      final asked = (isReturn: _isReturn, to: _to!.code, adults: _adults, children: _children, infants: _infants);
      final found = await context.session.api.searchFlights(
        from: _from!.code, to: asked.to, leaves: _leaves!, returns: _isReturn ? _returns : null, adults: _adults, children: _children, infants: _infants, cabin: _cabin);
      if (mounted) setState(() { _found = found; _asked = asked; });
    });
  }

  void _choose(FlightOffer offer) => context.push('/trips/${widget.trip.id}/checkout', extra: Choice(
      offerId: offer.id, isFlight: true, title: '${offer.carrier}, ${offer.segments.first.origin} – ${_asked.isReturn ? _asked.to : offer.segments.last.destination}',
      price: offer.price, adults: _asked.adults, children: _asked.children, infants: _asked.infants));

  PickField<DateTime> _day(String label, DateTime? value, DateTime first, ValueChanged<DateTime> onPicked) => PickField<DateTime>(
        label: label, empty: context.texts.chooseDate, value: value, error: context.texts.errorDates, show: (day) => dateText(context, day), onPicked: onPicked,
        pick: () => showDatePicker(context: context, firstDate: first, lastDate: _bookable().$2, initialDate: value == null || value.isBefore(first) ? first : value));

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final api = context.session.api;
    final shown = _found?.where((offer) => !_isDirectOnly || offer.stops == 0).toList();
    SuggestField<Airport> airport(String label, void Function(Airport?) onChanged) => SuggestField<Airport>(
        label: label, search: api.airports, show: (airport) => airport.label, detail: (airport) => airport.name, onChanged: (airport, _) => onChanged(airport));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Form(
        key: form,
        child: Panel(
          color: Brand.skyPale,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
            FieldRow([airport(texts.from, (airport) => _from = airport), airport(texts.to, (airport) => _to = airport)]),
            TickRow(label: texts.returnTrip, value: _isReturn, onChanged: (value) => setState(() => _isReturn = value)),
            FieldRow([
              _day(texts.departureDate, _leaves, _bookable().$1, (day) => setState(() {
                    _leaves = day;
                    if (_returns?.isBefore(day) ?? false) _returns = null;
                  })),
              if (_isReturn) _day(texts.returnDate, _returns, _leaves ?? _bookable().$1, (day) => setState(() => _returns = day)),
              ChoiceField<String>(
                label: texts.cabin, value: _cabin, onChanged: (value) => _cabin = value,
                options: {'Economy': texts.economy, 'PremiumEconomy': texts.premiumEconomy, 'Business': texts.business, 'First': texts.first}),
            ]),
            FieldRow([
              CountField(label: texts.adults, value: _adults, least: _infants > 1 ? _infants : 1, most: 9 - _children - _infants, onChanged: (value) => setState(() => _adults = value)),
              CountField(label: texts.childrenAges2To11, value: _children, most: 9 - _adults - _infants, onChanged: (value) => setState(() => _children = value)),
              CountField(
                label: texts.infants, value: _infants, most: _adults < 9 - _adults - _children ? _adults : 9 - _adults - _children,
                onChanged: (value) => setState(() => _infants = value)),
            ]),
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ]),
        ),
      ),
      const SizedBox(height: 24), ErrorNote(error),
      _Results(isBusy: isBusy, count: _found?.length, children: [
        TickRow(label: texts.directOnly, value: _isDirectOnly, onChanged: (value) => setState(() => _isDirectOnly = value)), const SizedBox(height: 12),
        for (final offer in shown ?? const <FlightOffer>[])
          Padding(
            padding: const EdgeInsets.only(bottom: 16),
            child: _FlightCard(offer, legs: offer.legs(isReturn: _asked.isReturn, destination: _asked.to), onChoose: () => _choose(offer))),
      ]),
    ]);
  }
}

class _FlightCard extends StatelessWidget {
  const _FlightCard(this.offer, {required this.legs, required this.onChoose});

  final FlightOffer offer;
  final List<List<Segment>> legs;
  final VoidCallback onChoose;

  /// Suppliers describe bags in English. The two usual kinds are put in the customer's language.
  String _bags(BuildContext context) {
    final texts = context.texts;
    if (offer.baggage == 'No baggage included') return texts.noBags;
    final parts = offer.baggage.replaceFirst('Includes ', '').split(', ');
    return [
      for (final part in parts)
        switch (RegExp(r'^(\d+) x (checked|cabin) bag$').firstMatch(part)) {
          final match? => match[2] == 'checked' ? texts.checkedBags(int.parse(match[1]!)) : texts.cabinBags(int.parse(match[1]!)),
          null => part,
        },
    ].join(', ');
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final clock = DateFormat.Hm(Localizations.localeOf(context).toLanguageTag());
    Widget leg(List<Segment> flights) {
      final (first, last) = (flights.first, flights.last);
      final days = DateUtils.dateOnly(last.arrival).difference(DateUtils.dateOnly(first.departure)).inHours / 24;
      final later = days.round() == 0 ? '' : ' (+${days.round()})';
      return Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(dateText(context, first.departure), style: context.font(16, color: Brand.muted)),
          // Times and airport codes read from left to right in every language.
          Text('${clock.format(first.departure)} ${first.origin} – ${clock.format(last.arrival)}$later ${last.destination}',
              textDirection: TextDirection.ltr, style: context.type.titleLarge),
          Text([flights.length == 1 ? texts.direct : texts.stops(flights.length - 1), for (final flight in flights) flight.flight].join(' · '),
              style: context.font(16, color: Brand.muted)),
        ]),
      );
    }

    return Panel(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(offer.carrier, style: context.type.titleMedium), const SizedBox(height: 8),
        for (final flights in legs) leg(flights),
        Text([offer.fare, _bags(context), if (offer.isRefundable case final isRefundable?) isRefundable ? texts.refundable : texts.nonRefundable].join(' · ')),
        const SizedBox(height: 14),
        _PriceRow(offer.price, name: '${offer.carrier}, ${clock.format(offer.segments.first.departure)}', onChoose: onChoose),
      ]),
    );
  }
}
