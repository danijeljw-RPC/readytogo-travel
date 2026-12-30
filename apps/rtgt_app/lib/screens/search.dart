import 'package:flutter_svg/flutter_svg.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show DateFormat;
import 'package:material_ui/material_ui.dart';

import '../airline_logos.dart';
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

/// The search form. On a narrow window it folds into one line once it finds something, and a tap opens or closes it.
class _SearchPanel extends StatefulWidget {
  const _SearchPanel({required this.found, required this.summary, required this.children});

  /// The latest results. Null before the first search.
  final List<Object>? found;

  /// What those results are for.
  final String summary;
  final List<Widget> children;

  @override
  State<_SearchPanel> createState() => _SearchPanelState();
}

class _SearchPanelState extends State<_SearchPanel> {
  bool _isOpen = true;

  @override
  void didUpdateWidget(_SearchPanel old) {
    super.didUpdateWidget(old);
    if (identical(widget.found, old.found)) return;
    _isOpen = widget.found?.isEmpty ?? true;
    // The search button is at the bottom of the form, so the results would otherwise start out of sight.
    if (!_isOpen && !context.isWide) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) Scrollable.ensureVisible(context, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final canFold = !context.isWide && (widget.found?.isNotEmpty ?? false);
    return Panel(
      color: Brand.skyPale, padding: EdgeInsets.zero,
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (canFold)
          Semantics(
            button: true, expanded: _isOpen,
            child: InkWell(
              onTap: () => setState(() => _isOpen = !_isOpen), hoverColor: Brand.skyLight,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
                child: Row(spacing: 12, children: [
                  Expanded(child: Text(widget.summary, style: context.type.titleSmall)),
                  Icon(_isOpen ? Icons.expand_less : Icons.expand_more, color: Brand.ink),
                ]),
              ),
            ),
          ),
        Visibility(
          key: const ValueKey('form'), visible: _isOpen || !canFold, maintainState: true,
          child: Padding(
            padding: EdgeInsets.fromLTRB(20, canFold ? 6 : 20, 20, 20),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: widget.children)),
        ),
      ]),
    );
  }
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

/// Lowest first. Equal ones keep the supplier's order.
List<T> _ranked<T>(Iterable<T> offers, double Function(T) rank) {
  final all = offers.indexed.toList()
    ..sort((a, b) => switch (rank(a.$2).compareTo(rank(b.$2))) { 0 => a.$1.compareTo(b.$1), final order => order });
  return [for (final (_, offer) in all) offer];
}

/// In the chosen order. An unknown rating goes last.
List<StayOffer> sortStays(Iterable<StayOffer> offers, StaySort sort) => _ranked(offers, (offer) => switch (sort) {
      StaySort.price => offer.price.amount, StaySort.stars => -(offer.stars ?? 0), StaySort.score => -(offer.score ?? 0),
    });

enum FlightSort { price, shortest, earliest }

List<FlightOffer> sortFlights(Iterable<FlightOffer> offers, FlightSort sort) => _ranked(offers, (offer) => switch (sort) {
      FlightSort.price => offer.price.amount, FlightSort.shortest => offer.travelTime.inMinutes.toDouble(),
      FlightSort.earliest => offer.legs.first.first.leavesAt.millisecondsSinceEpoch.toDouble(),
    });

/// When the way there leaves, by the clock at the airport.
enum DayPart {
  any(0, 24), morning(0, 12), afternoon(12, 18), evening(18, 24);

  const DayPart(this.from, this.until);

  final int from;
  final int until;

  bool holds(DateTime time) => time.hour >= from && time.hour < until;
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

  /// What the results are for, whatever has been changed in the form since.
  ({String place, DateTimeRange? dates, int adults, int children, int rooms}) _asked = (place: '', dates: null, adults: 1, children: 0, rooms: 1);

  Future<void> _search() => send(() async {
        final asked = (place: _destination.trim(), dates: _dates, adults: _adults, children: _ages.length, rooms: _rooms);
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
        child: _SearchPanel(
          found: _found,
          summary: [
            ownDirection(context, _asked.place),
            if (_asked.dates case final dates?) '${shortDate(context, dates.start)} – ${shortDate(context, dates.end)}',
            [texts.adultCount(_asked.adults), if (_asked.children > 0) texts.childCount(_asked.children), if (_asked.rooms > 1) texts.roomCount(_asked.rooms)].join(', '),
          ].join(' · '),
          children: [
            FieldRow([
              SuggestField<Place>(
                label: texts.whereTo, initialText: _destination, search: api.places, show: (place) => place.name, detail: (place) => place.region, acceptsText: true,
                onChanged: (place, text) { _place = place; _destination = text; }),
              PickField<DateTimeRange>(
                label: texts.stayDates, empty: texts.chooseDates, value: _dates, error: texts.errorDates, onPicked: (dates) => setState(() => _dates = dates),
                show: (dates) => context.isWide
                    ? tripDates(context, dates.start, dates.end)
                    : '${shortDate(context, dates.start, withWeekday: true)} – ${shortDate(context, dates.end, withWeekday: true)}',
                pick: () => showDateRangePicker(context: context, firstDate: _bookable().$1, lastDate: _bookable().$2, initialDateRange: _dates)),
            ]),
            FieldRow.short([
              CountField(label: texts.adults, value: _adults, least: 1, most: 8, onChanged: (value) => setState(() => _adults = value)),
              CountField(label: texts.children, value: _ages.length, most: 6, onChanged: (value) => setState(() => value > _ages.length ? _ages.add(8) : _ages.removeLast())),
              CountField(label: texts.rooms, value: _rooms, least: 1, most: 4, onChanged: (value) => setState(() => _rooms = value)),
            ]),
            if (_ages.isNotEmpty)
              FieldRow.short([
                for (final (index, age) in _ages.indexed)
                  ChoiceField<int>(
                    label: texts.childAge('${index + 1}'), value: age, options: {for (var years = 0; years < 18; years++) years: '$years'},
                    onChanged: (value) => setState(() => _ages[index] = value)),
              ]),
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ],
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
  bool _hasCheckedBagOnly = false;
  bool _isRefundableOnly = false;
  FlightSort _sort = FlightSort.price;
  DayPart _leavesIn = DayPart.any;

  /// Empty for any.
  String _airline = '';
  List<FlightOffer>? _found;

  /// What the results are for, whatever has been changed in the form since.
  ({String route, DateTime? leaves, DateTime? returns, int adults, int children, int infants}) _asked =
      (route: '', leaves: null, returns: null, adults: 1, children: 0, infants: 0);

  Future<void> _search() async {
    if (_from != null && _from?.code == _to?.code) return setState(() => error = context.texts.errorSameAirport);
    await send(() async {
      final asked = (
        route: '${_from!.code} – ${_to!.code}', leaves: _leaves, returns: _isReturn ? _returns : null, adults: _adults, children: _children, infants: _infants);
      final found = await context.session.api.searchFlights(
        from: _from!.code, to: _to!.code, leaves: _leaves!, returns: _isReturn ? _returns : null, adults: _adults, children: _children, infants: _infants, cabin: _cabin);
      if (!mounted) return;
      setState(() {
        _found = found;
        _asked = asked;
        if (!found.any((offer) => offer.carrier == _airline)) _airline = '';
      });
    });
  }

  void _choose(FlightOffer offer) => context.push('/trips/${widget.trip.id}/checkout', extra: Choice(
      offerId: offer.id, isFlight: true, title: '${offer.carrier}, ${offer.legs.first.first.origin} – ${offer.legs.first.last.destination}',
      price: offer.price, adults: _asked.adults, children: _asked.children, infants: _asked.infants));

  PickField<DateTime> _day(String label, DateTime? value, DateTime first, ValueChanged<DateTime> onPicked) => PickField<DateTime>(
        label: label, empty: context.texts.chooseDate, value: value, error: context.texts.errorDates, show: (day) => context.isWide ? dateText(context, day) : shortDate(context, day, withWeekday: true), onPicked: onPicked,
        pick: () => showDatePicker(context: context, firstDate: first, lastDate: _bookable().$2, initialDate: value == null || value.isBefore(first) ? first : value));

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final api = context.session.api;
    final found = _found ?? const [];
    final airlines = {for (final offer in found) offer.carrier}.toList()..sort();
    final shown = sortFlights(found.where((offer) => (!_isDirectOnly || offer.stops == 0) && (!_hasCheckedBagOnly || offer.hasCheckedBag) &&
        (!_isRefundableOnly || offer.isRefundable == true) && (_airline.isEmpty || offer.carrier == _airline) && _leavesIn.holds(offer.legs.first.first.departure)), _sort);
    SuggestField<Airport> airport(String label, void Function(Airport?) onChanged) => SuggestField<Airport>(
        label: label, search: api.airports, show: (airport) => airport.label, detail: (airport) => airport.name, onChanged: (airport, _) => onChanged(airport));
    final dates = [
      _day(texts.departureDate, _leaves, _bookable().$1, (day) => setState(() {
            _leaves = day;
            if (_returns?.isBefore(day) ?? false) _returns = null;
          })),
      if (_isReturn) _day(texts.returnDate, _returns, _leaves ?? _bookable().$1, (day) => setState(() => _returns = day)),
    ];
    final cabin = ChoiceField<String>(
      label: texts.cabin, value: _cabin, onChanged: (value) => _cabin = value,
      options: {'Economy': texts.economy, 'PremiumEconomy': texts.premiumEconomy, 'Business': texts.business, 'First': texts.first});
    final party = [
      CountField(label: texts.adults, value: _adults, least: _infants > 1 ? _infants : 1, most: 9 - _children - _infants, onChanged: (value) => setState(() => _adults = value)),
      CountField(label: texts.childrenAges2To11, value: _children, most: 9 - _adults - _infants, onChanged: (value) => setState(() => _children = value)),
      CountField(
        label: texts.infants, value: _infants, most: _adults < 9 - _adults - _children ? _adults : 9 - _adults - _children,
        onChanged: (value) => setState(() => _infants = value)),
    ];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Form(
        key: form,
        child: _SearchPanel(
          found: _found,
          summary: [
            asWritten(context, _asked.route),
            [for (final day in [_asked.leaves, _asked.returns]) if (day != null) shortDate(context, day)].join(' – '),
            [
              texts.adultCount(_asked.adults), if (_asked.children > 0) texts.childCount(_asked.children), if (_asked.infants > 0) texts.infantCount(_asked.infants),
            ].join(', '),
          ].join(' · '),
          children: [
            FieldRow([airport(texts.from, (airport) => _from = airport), airport(texts.to, (airport) => _to = airport)]),
            TickRow(label: texts.returnTrip, value: _isReturn, onChanged: (value) => setState(() => _isReturn = value)),
            if (context.isWide) ...[
              FieldRow([...dates, cabin]), FieldRow(party),
            ] else ...[
              FieldRow.short(dates, align: WrapCrossAlignment.start), FieldRow.short([cabin, ...party]),
            ],
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ],
        ),
      ),
      const SizedBox(height: 24), ErrorNote(error),
      _Results(isBusy: isBusy, count: _found?.length, children: [
        FieldRow([
          ChoiceField<FlightSort>(
            label: texts.sortBy, value: _sort, onChanged: (value) => setState(() => _sort = value),
            options: {FlightSort.price: texts.sortPrice, FlightSort.shortest: texts.sortShortest, FlightSort.earliest: texts.sortEarliest}),
          ChoiceField<DayPart>(
            label: texts.departureTime, value: _leavesIn, onChanged: (value) => setState(() => _leavesIn = value),
            options: {DayPart.any: texts.anyTime, DayPart.morning: texts.morning, DayPart.afternoon: texts.afternoon, DayPart.evening: texts.evening}),
          if (airlines.length > 1)
            ChoiceField<String>(
              label: texts.airline, value: _airline, onChanged: (value) => setState(() => _airline = value),
              options: {'': texts.anyAirline, for (final name in airlines) name: name}),
        ]),
        const SizedBox(height: 8),
        FieldRow([
          TickRow(label: texts.directOnly, value: _isDirectOnly, onChanged: (value) => setState(() => _isDirectOnly = value)),
          TickRow(label: texts.checkedBagOnly, value: _hasCheckedBagOnly, onChanged: (value) => setState(() => _hasCheckedBagOnly = value)),
          TickRow(label: texts.refundableOnly, value: _isRefundableOnly, onChanged: (value) => setState(() => _isRefundableOnly = value)),
        ]),
        const SizedBox(height: 16),
        if (shown.isEmpty) Heading(texts.noResults, style: context.type.titleLarge),
        for (final offer in shown)
          Padding(
            padding: const EdgeInsets.only(bottom: 16),
            child: _FlightCard(offer, onChoose: () => _choose(offer))),
      ]),
    ]);
  }
}

class _FlightCard extends StatelessWidget {
  const _FlightCard(this.offer, {required this.onChoose});

  final FlightOffer offer;
  final VoidCallback onChoose;

  /// Suppliers describe bags in English. The two usual kinds are put in the customer's language.
  Iterable<Tag> _bags(BuildContext context) sync* {
    final texts = context.texts;
    if (offer.baggage == 'No baggage included') {
      yield Tag.caution(texts.noBags, icon: Icons.no_luggage_outlined);
      return;
    }
    for (final part in offer.baggage.replaceFirst('Includes ', '').split(', ')) {
      final known = RegExp(r'^(\d+) x (checked|cabin) bag(?: (\(.+\)))?$').firstMatch(part);
      final weight = known?[3] == null ? '' : ' ${ownDirection(context, known![3]!)}';
      if (known?[2] == 'checked') {
        yield Tag.good('${texts.checkedBags(int.parse(known![1]!))}$weight', icon: Icons.luggage_outlined);
      } else {
        yield Tag(known == null ? ownDirection(context, part) : '${texts.cabinBags(int.parse(known[1]!))}$weight',
            icon: Icons.work_outline, color: Brand.muted, fill: Brand.white);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final clock = DateFormat.Hm(Localizations.localeOf(context).toLanguageTag());
    final legs = [
      for (final (index, flights) in offer.legs.indexed)
        _Leg(flights, label: offer.legs.length == 1 ? null : index == 0 ? texts.outboundFlight : texts.inboundFlight),
    ];
    return Panel(
      padding: EdgeInsets.all(context.isWide ? 20 : 18),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          _AirlineLogo(offer.carrierCode),
          const SizedBox(width: 12),
          Expanded(child: Heading(asWritten(context, offer.carrier), style: context.type.titleLarge)),
        ]),
        const SizedBox(height: 16),
        if (context.isWide && legs.length > 1)
          Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 40, children: [for (final leg in legs) Expanded(child: leg)])
        else
          Column(spacing: 18, children: legs),
        const SizedBox(height: 14),
        Text(ownDirection(context, offer.fare), style: context.font(17, weight: 650)),
        const SizedBox(height: 10),
        Wrap(spacing: 8, runSpacing: 8, children: [
          ..._bags(context),
          if (offer.isRefundable case final isRefundable?)
            isRefundable ? Tag(texts.refundable, icon: Icons.currency_exchange, color: Brand.muted, fill: Brand.white) : Tag.caution(texts.nonRefundable, icon: Icons.money_off),
        ]),
        const SizedBox(height: 14),
        _PriceRow(offer.price, name: '${offer.carrier}, ${clock.format(offer.legs.first.first.departure)}', onChoose: onChoose),
      ]),
    );
  }
}

/// The airline's own logo, or a plane when we have none. The airline's name is always next to it.
class _AirlineLogo extends StatelessWidget {
  const _AirlineLogo(this.code);

  final String code;

  @override
  Widget build(BuildContext context) {
    final logo = airlineLogos[code];
    return Container(
      width: 52, height: 52, padding: const EdgeInsets.all(6),
      decoration: BoxDecoration(
        color: logo == null ? Brand.skyLight : Brand.white, border: Border.all(color: Brand.outline, width: 2), borderRadius: BorderRadius.circular(12)),
      child: logo == null ? const Icon(Icons.flight_takeoff, size: 26, color: Brand.ink) : SvgPicture.asset('assets/airlines/$logo.svg', excludeFromSemantics: true),
    );
  }
}

/// One way of a flight: when and where it leaves and lands, and how long it takes.
class _Leg extends StatelessWidget {
  const _Leg(this.flights, {required this.label});

  final List<Segment> flights;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final (first, last) = (flights.first, flights.last);
    final clock = DateFormat.Hm(Localizations.localeOf(context).toLanguageTag());
    final small = context.font(16, color: Brand.muted);
    final length = FlightOffer.lengthOf(flights);
    final days = (DateUtils.dateOnly(last.arrival).difference(DateUtils.dateOnly(first.departure)).inHours / 24).round();
    final later = switch (days) { 0 => '', > 0 => ' +$days', _ => ' $days' };
    Widget end(String time, String airport, CrossAxisAlignment side) =>
        Column(textDirection: TextDirection.ltr, crossAxisAlignment: side, children: [Text(time, style: context.type.titleLarge), Text(airport, style: small)]);
    const line = Expanded(child: Divider(color: Brand.muted, thickness: 2));
    return MergeSemantics(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text([?label, dateText(context, first.departure)].join(' · '), style: small),
        const SizedBox(height: 4),
        // Times and airport codes read from left to right in every language.
        Row(textDirection: TextDirection.ltr, crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
          end(clock.format(first.departure), first.origin, CrossAxisAlignment.start),
          Expanded(
            child: Column(children: [
              Text(texts.travelTime(length.inHours, length.inMinutes % 60), textAlign: TextAlign.center, style: small),
              const Row(spacing: 6, children: [line, RotatedBox(quarterTurns: 1, child: Icon(Icons.flight, size: 18, color: Brand.muted)), line]),
              Text([
                if (flights.length == 1) texts.direct else texts.stops(flights.length - 1),
                if (flights.length > 1) flights.skip(1).map((flight) => flight.origin).join(', '),
              ].join(' · '), textAlign: TextAlign.center, style: small),
            ]),
          ),
          end('${clock.format(last.arrival)}$later', last.destination, CrossAxisAlignment.end),
        ]),
        Text(flights.map((flight) => flight.flight).join(', '), textDirection: TextDirection.ltr, style: small),
      ]),
    );
  }
}
