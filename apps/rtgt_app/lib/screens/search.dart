import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show NumberFormat;
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../fields.dart';
import '../flight_view.dart';
import '../flight_dates.dart';
import '../hotel_view.dart';
import '../photos.dart';
import '../theme.dart';
import '../widgets.dart';

/// Finds a stay or a flight for one trip.
class SearchPage extends StatelessWidget {
  const SearchPage({super.key, required this.tripId, required this.isFlight, this.isBoth = false});

  final String tripId;
  final bool isFlight;
  final bool isBoth;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.backToTrip, () => context.go('/trips/$tripId')), const SizedBox(height: 12), if (isBoth) JourneyStep(isFlight: isFlight),
      Heading(isFlight ? texts.findFlight : texts.findStay, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 24),
      Loaded(load: () => context.session.api.trip(tripId), builder: (context, trip, _) => isFlight ? _FlightSearch(trip, isBoth: isBoth) : _StaySearch(trip, isBoth: isBoth)),
    ]);
  }
}

/// A trip's own dates, unless they have passed or cannot be booked yet.
DateTimeRange? datesOf(Trip trip) {
  final (start, end) = (trip.start, trip.end);
  return start == null || end == null || !end.isAfter(start) || start.isBefore(bookableDays().$1) || end.isAfter(bookableDays().$2) ? null : DateTimeRange(start: start, end: end);
}

(DateTime, DateTime) bookableDays() {
  final today = DateUtils.dateOnly(DateTime.now());
  return (today, today.add(const Duration(days: 330)));
}

/// The search form, with what went wrong below it. On a narrow window it folds into one line once it is sent, whatever it finds.
/// A tap opens or closes it.
class SearchPanel extends StatefulWidget {
  const SearchPanel({super.key, required this.isBusy, required this.error, required this.found, required this.summary, required this.children});

  final bool isBusy;
  final String? error;

  /// The latest results. Null before the first search.
  final Object? found;

  /// What those results, or the ones on their way, are for.
  final String summary;
  final List<Widget> children;

  @override
  State<SearchPanel> createState() => _SearchPanelState();
}

class _SearchPanelState extends State<SearchPanel> {
  bool _isOpen = true;
  final _note = GlobalKey();

  @override
  void didUpdateWidget(SearchPanel old) {
    super.didUpdateWidget(old);
    if (widget.error != null && old.error == null) {
      _isOpen = true;
      return _show(() => _note.currentContext, ScrollPositionAlignmentPolicy.keepVisibleAtEnd);
    }
    final hasStarted = widget.isBusy && !old.isBusy;
    if (!hasStarted && identical(widget.found, old.found)) return;
    _isOpen = false;
    _show(() => context, ScrollPositionAlignmentPolicy.keepVisibleAtStart);
  }

  /// The search button is at the bottom of the form, so what comes of it would otherwise start out of sight on a phone.
  void _show(BuildContext? Function() part, ScrollPositionAlignmentPolicy policy) {
    if (context.isWide) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (part() case final shown?) Scrollable.ensureVisible(shown, alignmentPolicy: policy);
    });
  }

  @override
  Widget build(BuildContext context) {
    final canFold = !context.isWide && (widget.isBusy || widget.found != null);
    final panel = Panel(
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
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [panel, const SizedBox(height: 24), ErrorNote(widget.error, key: _note)]);
  }
}

class SearchResults extends StatelessWidget {
  const SearchResults({super.key, required this.isBusy, required this.count, required this.children});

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

enum StaySort { price, stars, score, distance }

/// Lowest first. Equal ones keep the supplier's order.
List<T> _ranked<T>(Iterable<T> offers, double Function(T) rank) {
  final all = offers.indexed.toList()
    ..sort((a, b) => switch (rank(a.$2).compareTo(rank(b.$2))) { 0 => a.$1.compareTo(b.$1), final order => order });
  return [for (final (_, offer) in all) offer];
}

/// Each hotel once, by its lowest price. Its own page has the rest.
Iterable<StayOffer> cheapestOfEach(Iterable<StayOffer> offers) {
  final hotels = <(String, String?), StayOffer>{};
  for (final offer in sortStays(offers, StaySort.price)) {
    hotels.putIfAbsent((offer.name, offer.address), () => offer);
  }
  return hotels.values;
}

/// In the chosen order. An unknown rating or distance goes last.
List<StayOffer> sortStays(Iterable<StayOffer> offers, StaySort sort) => _ranked(offers, (offer) => switch (sort) {
      StaySort.price => offer.price.amount, StaySort.stars => -(offer.stars ?? 0), StaySort.score => -(offer.score ?? 0),
      StaySort.distance => offer.kilometres ?? double.infinity,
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

typedef _StayDetails = ({String place, DateTimeRange? dates, int adults, int children, int rooms});

class _StaySearch extends StatefulWidget {
  const _StaySearch(this.trip, {required this.isBoth});

  final Trip trip;
  final bool isBoth;

  @override
  State<_StaySearch> createState() => _StaySearchState();
}

class _StaySearchState extends State<_StaySearch> with Sending {
  late String _destination = widget.trip.destination ?? '';
  Place? _place;
  late DateTimeRange? _dates = datesOf(widget.trip);
  int _adults = 1;
  int _rooms = 1;
  final _ages = <int>[];
  bool _isFreeOnly = false;
  bool _hasBreakfastOnly = false;
  final _amenities = <String>{};
  StaySort _sort = StaySort.price;
  List<StayOffer>? _found;

  /// What the results are for, whatever has been changed in the form since.
  _StayDetails _asked = (place: '', dates: null, adults: 1, children: 0, rooms: 1);

  /// What is being searched for now.
  late _StayDetails _asking;

  Future<void> _search() => send(() async {
        final asked = (place: _destination.trim(), dates: _dates, adults: _adults, children: _ages.length, rooms: _rooms);
        setState(() => _asking = asked);
        final found = await context.session.api.searchStays(
          destination: _destination.trim(), placeId: _place?.id, from: _dates!.start, to: _dates!.end, adults: _adults, childAges: [..._ages], rooms: _rooms);
        if (mounted) setState(() { _found = found; _asked = asked; });
      });

  void _open(StayOffer offer) => context.push('/trips/${widget.trip.id}/stays/${offer.id}${widget.isBoth ? '?$bothParameter' : ''}');

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final api = context.session.api;
    final asked = isBusy ? _asking : _asked;
    final matches = (_found ?? const <StayOffer>[]).where((offer) => (!_isFreeOnly || offer.freeUntil != null) && (!_hasBreakfastOnly || offer.hasBreakfast) && offer.amenities.containsAll(_amenities));
    final listed = {..._amenities, for (final offer in _found ?? const <StayOffer>[]) ...offer.amenities};
    final hasDistances = _sort == StaySort.distance || (_found ?? const []).any((offer) => offer.kilometres != null);
    final shown = sortStays(cheapestOfEach(matches), _sort);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Form(
        key: form,
        child: SearchPanel(
          isBusy: isBusy, error: error, found: _found,
          summary: [
            ownDirection(context, asked.place),
            if (asked.dates case final dates?) '${shortDate(context, dates.start)} – ${shortDate(context, dates.end)}',
            [texts.adultCount(asked.adults), if (asked.children > 0) texts.childCount(asked.children), if (asked.rooms > 1) texts.roomCount(asked.rooms)].join(', '),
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
                pick: () => showDateRangePicker(context: context, firstDate: bookableDays().$1, lastDate: bookableDays().$2, initialDateRange: _dates)),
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
      SearchResults(isBusy: isBusy, count: _found?.length, children: [
        FieldRow([
          ChoiceField<StaySort>(
            label: texts.sortBy, value: _sort, onChanged: (value) => setState(() => _sort = value),
            options: {StaySort.price: texts.sortPrice, StaySort.stars: texts.sortStars, StaySort.score: texts.sortScore, if (hasDistances) StaySort.distance: texts.sortDistance}),
          Column(children: [
            TickRow(label: texts.freeCancellationOnly, value: _isFreeOnly, onChanged: (value) => setState(() => _isFreeOnly = value)),
            TickRow(label: texts.breakfastOnly, value: _hasBreakfastOnly, onChanged: (value) => setState(() => _hasBreakfastOnly = value)),
          ]),
        ]),
        if (listed.isNotEmpty)
          Folded(texts.facilities, shown: 6, columnWidth: 220, [
            for (final MapEntry(key: amenity, value: name) in amenityNames(texts).entries)
              if (listed.contains(amenity))
                TickRow(label: name, value: _amenities.contains(amenity), onChanged: (value) => setState(() => value ? _amenities.add(amenity) : _amenities.remove(amenity))),
          ]),
        const SizedBox(height: 16),
        if (shown.isEmpty) Heading(texts.noResults, style: context.type.titleLarge),
        for (final offer in shown) Padding(padding: const EdgeInsets.only(bottom: 16), child: _StayCard(offer, place: _asked.place, onChoose: () => _open(offer))),
      ]),
    ]);
  }
}

class _StayCard extends StatelessWidget {
  const _StayCard(this.offer, {required this.place, required this.onChoose});

  final StayOffer offer;

  /// What was searched for.
  final String place;
  final VoidCallback onChoose;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final board = boardText(context, offer);
    final picture = HotelPicture(offer.image, isSmall: true);
    final facts = [if (offer.stars case final stars? when stars > 0) texts.stars(stars.floor()), if (offer.score case final score? when score > 0) texts.guestScore('$score')];
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Heading(asWritten(context, offer.name), style: context.type.titleLarge),
      if (facts.isNotEmpty) Text(facts.join(' · '), style: context.font(16, color: Brand.muted)),
      if (offer.address case final address?) Text(asWritten(context, address), style: context.font(16, color: Brand.muted)),
      if (offer.kilometres case final distance?)
        Text(
          texts.kilometresFrom(NumberFormat.decimalPattern(Localizations.localeOf(context).toLanguageTag()).format(distance), ownDirection(context, place)),
          style: context.font(16, color: Brand.muted)),
      const SizedBox(height: 10),
      Text(asWritten(context, offer.room), style: context.font(17, weight: 650)),
      if (board != null) Text(board),
      const SizedBox(height: 10),
      StayTags(offer),
      const SizedBox(height: 14),
      PriceRow(offer.price, name: offer.name, action: texts.seeRooms, onChoose: onChoose, isLowest: true, usual: offer.usualPrice, promotions: offer.promotions),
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

typedef _FlightDetails = ({String route, DateTime? leaves, DateTime? returns, int adults, int children, int infants});

class _FlightSearch extends StatefulWidget {
  const _FlightSearch(this.trip, {required this.isBoth});

  final Trip trip;
  final bool isBoth;

  @override
  State<_FlightSearch> createState() => _FlightSearchState();
}

class _FlightSearchState extends State<_FlightSearch> with Sending {
  Airport? _from;
  Airport? _to;
  late DateTime? _leaves = datesOf(widget.trip)?.start;
  late DateTime? _returns = datesOf(widget.trip)?.end;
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
  _FlightDetails _asked = (route: '', leaves: null, returns: null, adults: 1, children: 0, infants: 0);

  /// What is being searched for now.
  late _FlightDetails _asking;

  /// The last search that was answered.
  FlightAsk? _last;

  Future<void> _search() async {
    if (_from != null && _from?.code == _to?.code) return setState(() => error = context.texts.errorSameAirport);
    await _find(() => (from: _from!.code, to: _to!.code, leaves: _leaves!, returns: _isReturn ? _returns : null, adults: _adults, children: _children, infants: _infants, cabin: _cabin));
  }

  /// The same journey, people and cabin as the last search, whatever has been changed in the form since.
  Future<void> _searchDates(DateTime leaves, DateTime? returns) async {
    final (:from, :to, leaves: _, returns: _, :adults, :children, :infants, :cabin) = _last!;
    setState(() { _leaves = leaves; _returns = returns ?? _returns; });
    await _find(() => (from: from, to: to, leaves: leaves, returns: returns, adults: adults, children: children, infants: infants, cabin: cabin), checksForm: false);
  }

  Future<void> _find(FlightAsk Function() wanted, {bool checksForm = true}) async {
    await send(checksForm: checksForm, () async {
      final ask = wanted();
      final asked = (
        route: '${ask.from} – ${ask.to}', leaves: ask.leaves, returns: ask.returns, adults: ask.adults, children: ask.children, infants: ask.infants);
      setState(() => _asking = asked);
      final found = await context.session.api.searchFlights(ask);
      if (!mounted) return;
      setState(() {
        _found = found;
        _asked = asked;
        _last = ask;
        if (!found.any((offer) => offer.carrier == _airline)) _airline = '';
      });
    });
  }

  void _choose(FlightOffer offer) => context.push('/trips/${widget.trip.id}/checkout', extra: Choice(
      offerId: offer.id, product: Product.flight, title: '${offer.carrier}, ${offer.legs.first.first.origin} – ${offer.legs.first.last.destination}',
      price: offer.price, adults: _asked.adults, children: _asked.children, infants: _asked.infants, isBoth: widget.isBoth, flight: offer.flight));

  PickField<DateTime> _day(String label, DateTime? value, DateTime first, ValueChanged<DateTime> onPicked) => PickField<DateTime>(
        label: label, empty: context.texts.chooseDate, value: value, error: context.texts.errorDates, show: (day) => context.isWide ? dateText(context, day) : shortDate(context, day, withWeekday: true), onPicked: onPicked,
        pick: () => showDatePicker(context: context, firstDate: first, lastDate: bookableDays().$2, initialDate: value == null || value.isBefore(first) ? first : value));

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final api = context.session.api;
    final asked = isBusy ? _asking : _asked;
    final found = _found ?? const [];
    final airlines = {for (final offer in found) offer.carrier}.toList()..sort();
    // A dearer fare of the same flight may have what is asked for.
    final good = found.map((offer) => offer.cheapest((each) => (!_hasCheckedBagOnly || each.hasCheckedBag) && (!_isRefundableOnly || each.fare.refund.isAllowed == true))).nonNulls;
    final shown = sortFlights(good.where((offer) => (!_isDirectOnly || offer.stops == 0) && (_airline.isEmpty || offer.carrier == _airline) && _leavesIn.holds(offer.legs.first.first.departure)), _sort);
    SuggestField<Airport> airport(String label, void Function(Airport?) onChanged) => SuggestField<Airport>(
        label: label, search: api.airports, show: (airport) => airport.label, detail: (airport) => airport.name, onChanged: (airport, _) => onChanged(airport));
    final dates = [
      _day(texts.departureDate, _leaves, bookableDays().$1, (day) => setState(() {
            _leaves = day;
            if (_returns?.isBefore(day) ?? false) _returns = null;
          })),
      if (_isReturn) _day(texts.returnDate, _returns, _leaves ?? bookableDays().$1, (day) => setState(() => _returns = day)),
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
        child: SearchPanel(
          isBusy: isBusy, error: error, found: _found,
          summary: [
            asWritten(context, asked.route),
            [for (final day in [asked.leaves, asked.returns]) if (day != null) shortDate(context, day)].join(' – '),
            [
              texts.adultCount(asked.adults), if (asked.children > 0) texts.childCount(asked.children), if (asked.infants > 0) texts.infantCount(asked.infants),
            ].join(', '),
          ].join(' · '),
          children: [
            FieldRow([airport(texts.from, (airport) => _from = airport), airport(texts.to, (airport) => _to = airport)]),
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: context.isWide ? 280 : double.infinity),
              child: TickField(label: texts.returnTrip, value: _isReturn, onChanged: (value) => setState(() => _isReturn = value))),
            if (context.isWide) ...[
              FieldRow([...dates, cabin]), FieldRow(party),
            ] else ...[
              FieldRow.short(dates, align: WrapCrossAlignment.start), FieldRow.short([cabin, ...party]),
            ],
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ],
        ),
      ),
      if (_last case final last? when !isBusy && context.session.flightDatesEnabled)
        Padding(key: ValueKey(last), padding: const EdgeInsets.only(bottom: 16), child: FlightDates(last, bookable: bookableDays(), onSearch: _searchDates)),
      SearchResults(isBusy: isBusy, count: _found?.length, children: [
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
        FieldRow.ticks([
          TickRow(label: texts.directOnly, value: _isDirectOnly, onChanged: (value) => setState(() => _isDirectOnly = value)),
          TickRow(label: texts.checkedBagOnly, value: _hasCheckedBagOnly, onChanged: (value) => setState(() => _hasCheckedBagOnly = value)),
          TickRow(label: texts.refundableOnly, value: _isRefundableOnly, onChanged: (value) => setState(() => _isRefundableOnly = value)),
        ]),
        const SizedBox(height: 16),
        if (shown.isEmpty) Heading(texts.noResults, style: context.type.titleLarge),
        for (final offer in shown)
          // What is open stays with its flight when the list changes.
          Padding(
            key: ValueKey(offer.fares.first.id),
            padding: const EdgeInsets.only(bottom: 16),
            child: _FlightCard(offer, onChoose: _choose)),
      ]),
    ]);
  }
}

class _FlightCard extends StatelessWidget {
  const _FlightCard(this.offer, {required this.onChoose});

  final FlightOffer offer;
  final ValueChanged<FlightOffer> onChoose;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final fare = offer.fare;
    // Two offers may leave at the same time.
    String nameOf(FareOffer each) => [
      asWritten(context, offer.carrier),
      for (final flights in offer.legs) ...[
        for (final flight in flights) flight.flight, asWritten(context, '${flights.first.origin} – ${flights.last.destination}'), timesOf(context, flights).$1,
      ],
      ownDirection(context, each.fare.name), moneyText(context, each.price),
    ].join(', ');
    final legs = [
      for (final (index, flights) in offer.legs.indexed)
        _Leg(flights, label: offer.legs.length == 1 ? null : index == 0 ? texts.outboundFlight : texts.inboundFlight),
    ];
    return Panel(
      padding: EdgeInsets.all(context.isWide ? 20 : 18),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          AirlineLogo(offer.flight.carrierCode),
          const SizedBox(width: 12),
          Expanded(child: Heading(asWritten(context, offer.carrier), style: context.type.titleLarge)),
        ]),
        const SizedBox(height: 16),
        if (context.isWide && legs.length > 1)
          Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 40, children: [for (final leg in legs) Expanded(child: leg)])
        else
          Column(spacing: 18, children: legs),
        if (offer.legs.any((flights) => flights.any((flight) => flight.operatedBy != null || flight.onboard != null || flight.stopsAt.isNotEmpty))) _OnBoard(offer.legs),
        const SizedBox(height: 14),
        Text(ownDirection(context, fare.name), style: context.font(17, weight: 650)),
        const SizedBox(height: 10),
        Wrap(spacing: 8, runSpacing: 8, children: [
          if (fare.bags.isEmpty) Tag.caution(texts.noBags, icon: Icons.no_luggage_outlined),
          for (final bag in fare.bags)
            bag.kind == BagKind.checked
                ? Tag.good(bagText(context, bag), icon: bagIcon(bag.kind))
                : Tag(bagText(context, bag), icon: bagIcon(bag.kind), color: Brand.muted, fill: Brand.white),
          fare.refund.isAllowed == false
              ? Tag.caution(texts.nonRefundable, icon: Icons.money_off)
              : Tag(refundText(context, fare.refund), icon: Icons.currency_exchange, color: Brand.muted, fill: Brand.white),
          fare.change.isAllowed == false
              ? Tag.caution(texts.noChanges, icon: Icons.event_busy_outlined)
              : Tag(changeText(context, fare.change), icon: Icons.edit_calendar_outlined, color: Brand.muted, fill: Brand.white),
        ]),
        if (offer.shown.seatsLeft case final left? when left < 9) ...[const SizedBox(height: 10), Text(texts.seatsLeft(left), style: context.font(16, weight: 650))],
        const SizedBox(height: 14),
        PriceRow(offer.price, action: texts.choose, name: nameOf(offer.shown), onChoose: () => onChoose(offer)),
        if (offer.fares.length > 1) _Fares(offer, nameOf: nameOf, onChoose: (fare) => onChoose(offer.at(fare))),
      ]),
    );
  }
}

/// Every fare of the same flights, one beside the other. Closed until somebody wants to compare.
class _Fares extends StatefulWidget {
  const _Fares(this.offer, {required this.nameOf, required this.onChoose});

  final FlightOffer offer;
  final String Function(FareOffer fare) nameOf;
  final ValueChanged<FareOffer> onChoose;

  @override
  State<_Fares> createState() => _FaresState();
}

class _FaresState extends State<_Fares> {
  static const _gap = 12.0;
  bool _isOpen = false;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final FlightOffer(:fares, :shown, :legs) = widget.offer;
    // The same lines in the same order for each, so that what one leaves open shows.
    final kinds = [
      for (final (kind, name) in [
        ('SeatChoice', texts.seatChoice), ('Lounge', texts.lounge), ('PriorityCheckIn', texts.priorityCheckIn), ('PrioritySecurity', texts.prioritySecurity), ('PriorityBoarding', texts.priorityBoarding),
        ('PriorityBaggage', texts.priorityBaggage), ('Chauffeur', texts.chauffeur),
      ])
        if (fares.any((fare) => fare.perks.containsKey(kind))) (kind, name),
    ];
    final flights = [for (final leg in legs) for (final flight in leg) flight.flight];
    List<String> cabinsOf(FareOffer fare) => fare.cabins.every((cabin) => cabin == null) ? const []
        : fare.cabins.toSet().length == 1 ? [cabinText(context, fare.cabins.first!)]
        : [for (final (index, cabin) in fare.cabins.indexed) '${ownDirection(context, flights[index])}: ${cabin == null ? texts.notKnown : cabinText(context, cabin)}'];
    Widget card(FareOffer fare) {
      final more = ((fare.price.amount - shown.price.amount) * 100).round() / 100;
      final amount = moneyText(context, Money(fare.price.currency, more.abs()));
      Text line(String text, {bool isWarning = false}) => Text(text, style: context.font(16, color: isWarning ? Brand.caution : Brand.ink));
      return Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(color: fare == shown ? Brand.skyPale : Brand.white, border: Border.all(color: Brand.outline, width: 2), borderRadius: BorderRadius.circular(12)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
          Heading(ownDirection(context, fare.fare.name), style: context.type.titleMedium),
          for (final cabin in cabinsOf(fare)) line(cabin),
          if (fare.fare.bags.isEmpty) line(texts.noBags, isWarning: true),
          for (final bag in fare.fare.bags) line(bagText(context, bag)),
          line(refundText(context, fare.fare.refund), isWarning: fare.fare.refund.isAllowed == false),
          line(changeText(context, fare.fare.change), isWarning: fare.fare.change.isAllowed == false),
          for (final (kind, name) in kinds)
            line('$name: ${switch (fare.perks[kind]) { 'Included' => texts.included, 'Paid' => texts.forAFee, 'NotOffered' => texts.notOffered, _ => texts.notKnown }}'),
          if (fare.seatsLeft case final left? when left < 9) line(texts.seatsLeft(left)),
          const SizedBox(height: 4),
          Text(moneyText(context, fare.price), style: context.type.titleLarge),
          if (more != 0) line(more > 0 ? texts.priceMore(amount) : texts.priceLess(amount)),
          MergeSemantics(child: Semantics(label: widget.nameOf(fare), child: SunButton(label: texts.choose, onPressed: () => widget.onChoose(fare)))),
        ]),
      );
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const SizedBox(height: 6),
      Semantics(
        expanded: _isOpen,
        child: TextButton.icon(
          onPressed: () => setState(() => _isOpen = !_isOpen), iconAlignment: IconAlignment.end, icon: Icon(_isOpen ? Icons.expand_less : Icons.expand_more, size: 20),
          label: Text(texts.compareFares(fares.length), semanticsLabel: [texts.compareFares(fares.length), ...flights].join(', ')))),
      if (_isOpen)
        LayoutBuilder(builder: (context, size) {
          final across = (size.maxWidth / 260).floor().clamp(1, 4);
          return Column(spacing: _gap, children: [
            for (final row in [for (var start = 0; start < fares.length; start += across) fares.skip(start).take(across).toList()])
              IntrinsicHeight(
                child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: _gap, children: [
                  for (final fare in row) Expanded(child: card(fare)),
                  for (var empty = row.length; empty < across; empty++) const Spacer(),
                ])),
          ]);
        }),
    ]);
  }
}

/// Each flight of a result, with who flies it and what is on board. Closed until somebody wants to know.
class _OnBoard extends StatefulWidget {
  const _OnBoard(this.legs);

  final List<List<Segment>> legs;

  @override
  State<_OnBoard> createState() => _OnBoardState();
}

class _OnBoardState extends State<_OnBoard> {
  bool _isOpen = false;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const SizedBox(height: 6),
      Semantics(
        expanded: _isOpen,
        child: TextButton.icon(
          onPressed: () => setState(() => _isOpen = !_isOpen), iconAlignment: IconAlignment.end, icon: Icon(_isOpen ? Icons.expand_less : Icons.expand_more, size: 20),
          label: Text(texts.onBoard, semanticsLabel: [texts.onBoard, for (final flights in widget.legs) for (final flight in flights) flight.flight].join(', ')))),
      if (_isOpen)
        for (final flight in widget.legs.expand((flights) => flights))
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(asWritten(context, '${flight.flight} · ${flight.origin} – ${flight.destination}'), style: context.font(17, weight: 650)),
              if (flight.operatedBy == null && flight.onboard == null && flight.stopsAt.isEmpty) Text(texts.notKnown, style: context.font(16, color: Brand.muted)) else FlightFacts(flight, isOpen: true),
            ]),
          ),
    ]);
  }
}

/// One way of a flight: when and where it leaves and lands, and how long it takes.
class _Leg extends StatelessWidget {
  const _Leg(this.flights, {required this.label});

  final List<Segment> flights;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final (first, last) = (flights.first, flights.last);
    final small = context.font(16, color: Brand.muted);
    final length = FlightDetails.lengthOf(flights);
    final (leaves, lands) = timesOf(context, flights);
    Widget end(String time, String airport, CrossAxisAlignment side) =>
        Column(textDirection: TextDirection.ltr, crossAxisAlignment: side, children: [Text(time, style: context.type.titleLarge), Text(airport, style: small)]);
    const line = Expanded(child: Divider(color: Brand.muted, thickness: 2));
    return MergeSemantics(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text([?label, dateText(context, first.departure)].join(' · '), style: small),
        const SizedBox(height: 4),
        // Times and airport codes read from left to right in every language.
        Row(textDirection: TextDirection.ltr, crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
          end(leaves, first.origin, CrossAxisAlignment.start),
          Expanded(
            child: Column(children: [
              Text(durationText(context, length), textAlign: TextAlign.center, style: small),
              const Row(spacing: 6, children: [line, RotatedBox(quarterTurns: 1, child: Icon(Icons.flight, size: 18, color: Brand.muted)), line]),
              Text([
                stopsText(context, flights),
                if (flights.length > 1) flights.skip(1).map((flight) => flight.origin).join(', '),
              ].join(' · '), textAlign: TextAlign.center, style: small),
            ]),
          ),
          end(lands, last.destination, CrossAxisAlignment.end),
        ]),
        Text(flights.map((flight) => flight.flight).join(', '), textDirection: TextDirection.ltr, style: small),
      ]),
    );
  }
}
