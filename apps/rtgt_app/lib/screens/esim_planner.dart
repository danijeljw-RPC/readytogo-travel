import 'dart:async';

import 'package:intl/intl.dart' show NumberFormat;
import 'package:material_ui/material_ui.dart';
import 'package:rtgt_artwork/rtgt_artwork.dart';

import '../api.dart';
import '../booking.dart';
import '../esims.dart';
import '../fields.dart';
import '../hotel_view.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../widgets.dart';
import 'esim_checkout.dart';
import 'esims.dart';
import 'search.dart' show SearchPanel;

/// The longest trip that can be planned.
const mostTripDays = 365;

enum _Want { any, amount, unlimited }

/// Devices that need the same data.
class _Group {
  int count = 1;
  _Want want = _Want.any;
  final gigabytes = TextEditingController(text: '5');

  EsimNeed get need => EsimNeed(count: count, isUnlimited: want == _Want.unlimited, megabytes: want == _Want.amount ? megabytesIn(gigabytes.text) : null);
}

/// Reads "1.5" and "1,5" as gigabytes. Null when it is no amount that can be asked for.
int? megabytesIn(String gigabytes) {
  final text = gigabytes.trim().replaceAll(',', '.');
  final amount = RegExp(r'^\d{1,5}(\.\d{1,3})?$').hasMatch(text) ? (double.parse(text) * 1000).round() : 0;
  return amount < 1 || amount > 10000000 ? null : amount;
}

/// What came of a search.
class _Found {
  _Found(this.stops, this.all, this.without, {this.cruise});

  /// What was asked for.
  final List<EsimStop> stops;
  final EsimResults all;

  /// What it was for, on a cruise.
  final EsimCruise? cruise;

  /// The same without the stopovers that may be left out. Null when there are none.
  final EsimResults? without;
}

/// Finds plans for a trip to one or more countries.
class EsimPlanner extends StatefulWidget {
  const EsimPlanner(this.places, {super.key, this.ports, this.trip});

  final EsimPlaces places;

  /// Where ships call. With them, it is for a cruise.
  final List<EsimPort>? ports;

  /// What to start with.
  final EsimTripPlan? trip;

  @override
  State<EsimPlanner> createState() => _EsimPlannerState();
}

class _EsimPlannerState extends State<EsimPlanner> with Sending, FollowsLanguage {
  late var _stops = [for (final stop in widget.trip?.stops ?? const <EsimStop>[]) if (widget.places.country(stop.places.single) != null) stop];
  bool _hasDates = true;
  late DateTimeRange? _dates = widget.trip?.dates;
  final _days = TextEditingController(text: '7');
  late final _groups = [_Group()..count = widget.trip?.travellers ?? 1];
  bool _hotspot = false;
  EsimService _service = EsimService.inPort;
  final _line = TextEditingController();
  final _ship = TextEditingController();
  _Found? _found;

  /// The language or currency has changed since the search that is under way was sent.
  bool _isOutdated = false;
  List<EsimStop> _asked = const [];
  bool _isWithout = false;
  EsimSort _sort = EsimSort.cheapest;

  /// What was chosen for each need, when there are several.
  final _chosen = <EsimMatch, EsimOption>{};

  @override
  void dispose() {
    _days.dispose();
    _line.dispose();
    _ship.dispose();
    for (final group in _groups) {
      group.gigabytes.dispose();
    }
    super.dispose();
  }

  @override
  void didUpdateWidget(EsimPlanner old) {
    super.didUpdateWidget(old);
    if (widget.places.currency != old.places.currency) readAgain();
  }

  /// The plans are named in the customer's language, and priced in the currency that they chose.
  @override
  void readAgain() {
    _isOutdated = true;
    if (_found == null || isBusy) return;
    WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) unawaited(_search()); });
  }

  int? get _tripDays => _hasDates ? (_dates == null ? null : daysBetween(_dates!.start, _dates!.end) + 1) : _typedDays;
  int? get _typedDays => switch (int.tryParse(_days.text.trim())) { final days? when days >= 1 && days <= mostTripDays => days, _ => null };

  Future<void> _search() => send(() async {
        final (stops, api) = ([..._stops], context.session.api);
        final (dates, days, needs, hotspot) = (_hasDates ? _dates : null, _typedDays, [for (final group in _groups) group.need], _hotspot);
        final cruise = widget.ports == null ? null : EsimCruise(service: _service, line: _line.text.trim(), ship: _ship.text.trim(), dates: dates, stops: stops);
        setState(() => _asked = stops);
        Future<EsimResults> search(List<EsimStop> stops) =>
            api.searchEsims(currency: widget.places.currency, stops: stops, dates: dates, days: days, needs: needs, hotspot: hotspot, cruise: cruise);
        final needed = [...stops.where((stop) => !stop.isOptional)];
        late List<EsimResults> results;
        do {
          _isOutdated = false;
          results = await Future.wait([search(stops), if (needed.isNotEmpty && needed.length < stops.length) search(needed)]);
        } while (mounted && _isOutdated);
        final [all, ...others] = results;
        if (mounted) setState(() { _found = _Found(stops, all, others.firstOrNull, cruise: cruise); _isWithout = _isWithout && others.isNotEmpty; _chosen.clear(); });
      });

  void _add(EsimStop stop) => setState(() {
        // A ship can call at the same port twice.
        final isKnown = stop.port == null && _stops.any((known) => known.port == null && known.region == stop.region && (stop.region != null || known.places.single == stop.places.single));
        if (!isKnown) _stops = [..._stops, stop];
      });

  Future<void> _choose(_Place place) async {
    if (place.port case final port?) return _add(EsimStop(port: port, places: [port.place]));
    final region = place.region;
    if (region == null) return _add(EsimStop(places: [place.country!.code]));
    final chosen = await _checklist(region.name, region.countries, {...region.countries});
    if (chosen != null && chosen.isNotEmpty) _add(EsimStop(region: region.key, places: chosen));
  }

  /// Every country, with those on the trip ticked.
  Future<void> _chooseMany() async {
    final texts = context.texts;
    final single = {for (final stop in _stops) if (stop.region == null) stop.places.single};
    final chosen = await _checklist(texts.countries, [for (final country in widget.places.countries) if (country.isAvailable || single.contains(country.code)) country.code], single);
    if (chosen == null || !mounted) return;
    setState(() => _stops = [
          for (final stop in _stops)
            if (stop.region != null || chosen.contains(stop.places.single)) stop,
          for (final code in chosen)
            if (!single.contains(code)) EsimStop(places: [code]),
        ]);
  }

  Future<List<String>?> _checklist(String title, List<String> codes, Set<String> ticked) =>
      showAbout<List<String>>(context, (_) => _Checklist(widget.places, title: title, codes: codes, ticked: ticked));

  Future<void> _change(EsimStop stop) async {
    final changed = await showAbout<EsimStop>(context, (_) => _StopDialog(widget.places, stop, name: _nameOf(stop), trip: _hasDates ? _dates : null, checklist: _checklist));
    if (changed != null && mounted) setState(() => _stops = [for (final one in _stops) identical(one, stop) ? changed : one]);
  }

  String _nameOf(EsimStop stop) => stop.port != null ? _portName(stop.port!) : stop.region == null ? widget.places.nameOf(stop.places.single) : widget.places.region(stop.region!)?.name ?? stop.region!;

  void _useDates(DateTimeRange dates) => setState(() {
        _dates = dates;
        // Days outside the trip are no days of it.
        _stops = [
          for (final stop in _stops)
            stop.dates == null || (!stop.dates!.start.isBefore(dates.start) && !stop.dates!.end.isAfter(dates.end))
                ? stop : EsimStop(region: stop.region, port: stop.port, places: stop.places, isOptional: stop.isOptional),
        ];
      });

  Future<void> _estimate(_Group group) async {
    final amount = await showAbout<int>(context, (_) => _Estimator(days: _tripDays ?? 7));
    if (amount != null && mounted) setState(() => group.gigabytes.text = NumberFormat('0.###', 'en').format(amount / 1000));
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final places = widget.places;
    final today = DateUtils.dateOnly(DateTime.now());
    final found = _found;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Form(
        key: form,
        child: SearchPanel(
          isBusy: isBusy, error: error, found: found, summary: _asked.map(_nameOf).join(', '),
          children: [
            if (widget.ports != null)
              FieldRow([
                LabelledField(label: texts.cruiseLine, controller: _line, maxLength: 100), LabelledField(label: texts.shipName, controller: _ship, maxLength: 100),
                ChoiceField<EsimService>(
                  label: texts.whereData, value: _service, options: {for (final one in EsimService.values) one: one.label(texts)}, onChanged: (value) => setState(() => _service = value)),
              ]),
            Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 8, children: [
              Expanded(
                child: SuggestField<_Place>(
                  label: widget.ports != null ? texts.portOrCountry : texts.countryOrRegion, minimum: 1, isForSeveral: true, show: (place) => place.name,
                  detail: (place) => place.port?.country ?? (place.region == null ? '' : texts.countryCount(place.region!.countries.length)),
                  search: (text) async => matching(_Place.all(places, widget.ports), text, (place) => (place.name, place.others)).take(8).toList(),
                  validator: () => _stops.isEmpty ? texts.errorChoose : null,
                  onChanged: (place, _) { if (place != null) unawaited(_choose(place)); })),
              if (widget.ports == null) IconButton.outlined(
                tooltip: texts.chooseCountries, icon: const Icon(Icons.checklist), onPressed: _chooseMany,
                style: IconButton.styleFrom(minimumSize: const Size(56, 56), foregroundColor: Brand.ink, backgroundColor: Brand.white, side: Brand.border,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)))),
            ]),
            if (_stops.isNotEmpty)
              Wrap(spacing: 8, runSpacing: 4, children: [
                for (final stop in _stops)
                  _StopChip(
                    places, stop, name: _nameOf(stop), onPressed: () => _change(stop), onDeleted: () => setState(() => _stops = [..._stops.where((one) => !identical(one, stop))])),
              ]),
            FieldRow([
              ChoiceField<bool>(
                label: texts.tripLength, value: _hasDates, options: {true: texts.dates, false: texts.numberOfDays}, onChanged: (value) => setState(() => _hasDates = value)),
              if (_hasDates)
                PickField<DateTimeRange>(
                  label: texts.dates, empty: texts.chooseDates, value: _dates, error: texts.errorDates, onPicked: _useDates,
                  show: (dates) => '${shortDate(context, dates.start, withWeekday: true)} – ${shortDate(context, dates.end, withWeekday: true)}',
                  pick: () => showDateRangePicker(context: context, firstDate: today, lastDate: today.add(const Duration(days: 730)), initialDateRange: _dates))
              else
                LabelledField(
                  label: texts.numberOfDays, controller: _days, keyboard: TextInputType.number, maxLength: 3, validator: (_) => _typedDays == null ? texts.errorDays(mostTripDays) : null),
            ]),
            for (final (index, group) in _groups.indexed) _groupFields(texts, group, index),
            Wrap(spacing: 12, runSpacing: 8, children: [
              if (_groups.length < 10)
                TextButton.icon(onPressed: () => setState(() => _groups.add(_Group())), icon: const Icon(Icons.add), label: Text(texts.addDevice)),
            ]),
            TickField(label: texts.needHotspot, value: _hotspot, onChanged: (value) => setState(() => _hotspot = value)),
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ],
        ),
      ),
      if (isBusy) const Center(child: Padding(padding: EdgeInsets.all(48), child: CircularProgressIndicator()))
      else if (found != null) _results(texts, found),
    ]);
  }

  Widget _groupFields(Texts texts, _Group group, int index) => FieldRow([
        FieldRow.short(key: ObjectKey(group), [
          CountField(label: texts.devices, value: group.count, least: 1, most: 20, onChanged: (value) => setState(() => group.count = value)),
          if (_groups.length > 1)
            TextButton(
              onPressed: () => setState(() {
                _groups.removeAt(index);
                // The box is still there until the page is drawn again.
                WidgetsBinding.instance.addPostFrameCallback((_) => group.gigabytes.dispose());
              }),
              child: Text(texts.remove)),
        ]),
        ChoiceField<_Want>(
          label: texts.data, value: group.want, options: {_Want.any: texts.anyAmount, _Want.amount: texts.fixedData, _Want.unlimited: texts.unlimited},
          onChanged: (value) => setState(() => group.want = value)),
        if (group.want == _Want.amount)
          Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 8, children: [
            Expanded(
              child: LabelledField(
                label: texts.gigabytes, controller: group.gigabytes, keyboard: const TextInputType.numberWithOptions(decimal: true), maxLength: 9,
                validator: (value) => megabytesIn(value) == null ? texts.errorGigabytes : null)),
            OutlinedButton(
              onPressed: () => _estimate(group), style: OutlinedButton.styleFrom(minimumSize: const Size(48, 56), padding: const EdgeInsets.symmetric(horizontal: 14)), child: Text(texts.estimate)),
          ]),
      ]);

  Widget _results(Texts texts, _Found found) {
    final results = _isWithout ? found.without ?? found.all : found.all;
    final stops = _isWithout && found.without != null ? [...found.stops.where((stop) => !stop.isOptional)] : found.stops;
    final wanted = {for (final stop in stops) ...stop.places};
    final cruise = found.cruise?.without(stops);
    final isForSeveral = results.matches.where((match) => match.options.isNotEmpty).length > 1;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (found.without != null) ...[
        Wrap(spacing: 8, runSpacing: 8, children: [
          for (final (label, isWithout) in [(texts.withStopovers, false), (texts.withoutStopovers, true)])
            ChoiceButton(label, isChosen: isWithout == _isWithout, onPressed: () => setState(() { _isWithout = isWithout; _chosen.clear(); })),
        ]),
        const SizedBox(height: 18),
      ],
      if (cruise?.seaDays case final days? when days > 0) Padding(padding: const EdgeInsets.only(bottom: 18), child: Text(texts.seaDays(days), style: context.type.titleMedium)),
      if (results.atSea case final atSea?) ..._atSea(texts, atSea, cruise!),
      if (results.matches.any((match) => match.options.length > 1)) ...[
        SizedBox(
          width: 280,
          child: ChoiceField<EsimSort>(
            label: texts.sortBy, value: _sort, onChanged: (value) => setState(() => _sort = value),
            options: {EsimSort.cheapest: texts.sortPrice, EsimSort.fewest: texts.sortFewest, EsimSort.value: texts.sortValue})),
        const SizedBox(height: 20),
      ],
      for (final match in results.matches)
        Padding(
          padding: const EdgeInsets.only(bottom: 28),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            if (match.options.isEmpty) ...[
              Heading(_needText(texts, match), style: context.type.titleLarge), Text(texts.noPlans, style: context.type.titleMedium),
              _Gaps(widget.places, match.gaps, start: results.start),
            ] else
              // A new order starts at the top again.
              Folded(
                _needText(texts, match), key: ValueKey((_sort, results)), shown: 3, style: context.type.headlineSmall,
                [for (final option in match.sorted(_sort)) Padding(padding: const EdgeInsets.only(bottom: 8), child: _OptionCard(
                  widget.places, results, match, option, wanted: wanted, ports: cruise?.stops,
                  action: isForSeveral
                      ? ChoiceButton(texts.chooseOption, isChosen: _chosen[match] == option, onPressed: () => setState(() => _chosen[match] = option))
                      : BuyButton(widget.places.currency, [EsimWish.option(results, match.count, option)], tripId: widget.trip?.tripId, cruise: cruise)))]),
            if (!match.isComplete && match.options.isNotEmpty) Text(texts.moreCombinations, style: context.font(16, color: Brand.muted)),
          ]),
        ),
      if (isForSeveral && _chosen.isNotEmpty)
        Panel(
          color: Brand.skyPale,
          child: SizedBox(
            width: double.infinity,
            child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
              Semantics(
                liveRegion: true,
                child: Text(
                  '${texts.deviceCount(_chosen.keys.fold(0, (sum, match) => sum + match.count))} · ${moneyText(context, Money(widget.places.currency, _chosen.values.fold(0.0, (sum, option) => sum + option.total.amount)))}',
                  style: context.type.titleLarge)),
              BuyButton(widget.places.currency, [for (final MapEntry(key: match, value: option) in _chosen.entries) EsimWish.option(results, match.count, option)], tripId: widget.trip?.tripId, cruise: cruise),
            ]),
          ),
        ),
    ]);
  }

  /// Only what is proven for the ship. Plans for the ports follow in any case.
  List<Widget> _atSea(Texts texts, EsimAtSea atSea, EsimCruise cruise) => [
        if (atSea.plans.isEmpty)
          Tag.caution(atSea.needsDetails ? texts.seaDetails : texts.noSeaService, icon: Icons.directions_boat_outlined)
        else ...[
          Heading(texts.atSea, style: context.type.headlineSmall),
          for (final EsimShipPlan(:plan, :provider, :service) in atSea.plans)
            Padding(
              padding: const EdgeInsets.only(top: 14),
              child: Panel(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
                  Wrap(spacing: 12, crossAxisAlignment: WrapCrossAlignment.end, children: [
                    Text(moneyText(context, plan.price), style: context.type.headlineSmall), if (_devices > 1) Text(texts.perDevice),
                  ]),
                  Tag.good(service.label(texts), icon: Icons.directions_boat_outlined),
                  Text(asWritten(context, plan.name), style: context.type.titleMedium),
                  PlanFacts(plan), Text([provider, cruise.ship].join(' · ')), if (PlanTags.hasAny(plan)) PlanTags(plan),
                  BuyButton(widget.places.currency, [EsimWish.atSea(_devices, plan, cruise.dates!)], cruise: cruise),
                ]),
              ),
            ),
        ],
        const SizedBox(height: 28), Heading(texts.inPort, style: context.type.headlineSmall), const SizedBox(height: 14),
      ];

  /// Those that were asked about.
  int get _devices => _found!.all.matches.fold(0, (sum, match) => sum + match.count);

  String _needText(Texts texts, EsimMatch match) => '${texts.deviceCount(match.count)} · ${switch (match.data) {
        null => texts.anyAmount, EsimData(megabytes: final amount?) => megabytesText(context, amount), _ => texts.unlimitedData,
      }}';
}

/// Something to choose in the search box.
class _Place {
  _Place.country(EsimCountry this.country) : region = null, port = null, name = country.name, others = [country.code, ...country.aliases];
  _Place.region(EsimRegion this.region) : country = null, port = null, name = region.name, others = region.aliases;
  _Place.port(EsimPort this.port) : country = null, region = null, name = port.name, others = port.aliases;

  /// On a cruise each port counts by itself, and a country is for one that is not in the list.
  static List<_Place> all(EsimPlaces places, List<EsimPort>? ports) => [
        for (final port in ports ?? const <EsimPort>[]) _Place.port(port), for (final country in places.countries) _Place.country(country),
        if (ports == null) for (final region in places.regions) _Place.region(region),
      ];

  final EsimCountry? country;
  final EsimRegion? region;
  final EsimPort? port;
  final String name;
  final List<String> others;
}

String _portName(EsimPort port) => '${port.name}, ${port.country}';

class _StopChip extends StatelessWidget {
  const _StopChip(this.places, this.stop, {required this.name, required this.onPressed, required this.onDeleted});

  final EsimPlaces places;
  final EsimStop stop;
  final String name;
  final VoidCallback onPressed;
  final VoidCallback onDeleted;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final details = [
      if (stop.region != null) texts.countryCount(stop.places.length),
      if (stop.dates case final dates?) '${shortDate(context, dates.start)} – ${shortDate(context, dates.end)}',
      if (stop.isOptional) texts.optionalStop,
    ];
    return InputChip(
      avatar: Artwork(stop.region == null ? places.country(stop.places.single)?.assetKey ?? 'flag' : places.region(stop.region!)?.assetKey ?? 'region', width: 28, height: 21),
      label: Text([name, ...details].join(' · '), style: context.font(16, weight: 650), softWrap: true, maxLines: 4),
      onPressed: onPressed, onDeleted: onDeleted, deleteButtonTooltipMessage: texts.removeFile(name), deleteIconColor: Brand.ink,
      backgroundColor: Brand.white, side: const BorderSide(color: Brand.outline, width: 2), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    );
  }
}

/// Countries to tick. The answer keeps their order.
class _Checklist extends StatefulWidget {
  const _Checklist(this.places, {required this.title, required this.codes, required this.ticked});

  final EsimPlaces places;
  final String title;
  final List<String> codes;
  final Set<String> ticked;

  @override
  State<_Checklist> createState() => _ChecklistState();
}

class _ChecklistState extends State<_Checklist> {
  late final _ticked = {...widget.ticked};
  late final _sorted = [for (final country in widget.places.countries) if (widget.codes.contains(country.code)) country];
  final _typed = TextEditingController();

  @override
  void dispose() {
    _typed.dispose();
    super.dispose();
  }

  void _tick(Iterable<String> codes, bool isOn) => setState(() => isOn ? _ticked.addAll(codes) : _ticked.removeAll(codes));

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final typed = _typed.text.trim();
    final shown = typed.isEmpty ? _sorted : matching(_sorted, typed, (country) => (country.name, [country.code, ...country.aliases]));
    final codes = [for (final country in shown) country.code];
    return Dialog(
      insetPadding: const EdgeInsets.all(16),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 480),
        child: Padding(
          padding: EdgeInsets.all(context.isWide ? 24 : 18),
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Flexible(
              child: ListView(shrinkWrap: true, children: [
                Heading(widget.title, style: context.type.headlineSmall), const SizedBox(height: 16),
                if (_sorted.length > 8) ListenableBuilder(listenable: _typed, builder: (_, _) => Labelled(label: texts.findCountry, child: TextField(controller: _typed, autocorrect: false, onChanged: (_) => setState(() {})))),
                if (shown.length > 1) TickRow(label: texts.allOfThem, value: codes.every(_ticked.contains), onChanged: (isOn) => _tick(codes, isOn)),
                if (shown.isEmpty) Padding(padding: const EdgeInsets.symmetric(vertical: 16), child: Text(texts.noCountry)),
                for (final country in shown) TickRow(label: country.name, value: _ticked.contains(country.code), onChanged: (isOn) => _tick([country.code], isOn)),
              ]),
            ),
            const SizedBox(height: 16),
            Wrap(spacing: 12, runSpacing: 12, children: [
              SunButton(label: texts.chooseCount(_ticked.length), onPressed: () => Navigator.pop(context, [for (final country in _sorted) if (_ticked.contains(country.code)) country.code])),
              TextButton(onPressed: () => Navigator.pop(context), child: Text(texts.cancel)),
            ]),
          ]),
        ),
      ),
    );
  }
}

/// When a stop is, and whether the traveller could do without it.
class _StopDialog extends StatefulWidget {
  const _StopDialog(this.places, this.stop, {required this.name, required this.trip, required this.checklist});

  final EsimPlaces places;
  final EsimStop stop;
  final String name;

  /// Null while the trip has no dates.
  final DateTimeRange? trip;
  final Future<List<String>?> Function(String title, List<String> codes, Set<String> ticked) checklist;

  @override
  State<_StopDialog> createState() => _StopDialogState();
}

class _StopDialogState extends State<_StopDialog> {
  late DateTimeRange? _dates = widget.stop.dates;
  late bool _isOptional = widget.stop.isOptional;
  late List<String> _chosen = widget.stop.places;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final trip = widget.trip;
    final region = widget.stop.region == null ? null : widget.places.region(widget.stop.region!);
    return FormDialog(
      title: widget.name, action: texts.save, isBusy: false,
      onSend: () => Navigator.pop(context, EsimStop(region: widget.stop.region, port: widget.stop.port, places: _chosen, dates: _dates, isOptional: _isOptional)),
      children: [
        if (trip != null) ...[
          PickField<DateTimeRange>(
            label: texts.dates, empty: texts.wholeTrip, value: _dates, error: texts.errorDates, onPicked: (dates) => setState(() => _dates = dates),
            show: (dates) => '${shortDate(context, dates.start)} – ${shortDate(context, dates.end)}',
            pick: () => showDateRangePicker(context: context, firstDate: trip.start, lastDate: trip.end, currentDate: trip.start, initialDateRange: _dates)),
          if (_dates != null) TextButton(onPressed: () => setState(() => _dates = null), child: Text(texts.clearDates)),
        ],
        if (region != null)
          OutlinedButton(
            onPressed: () async {
              final chosen = await widget.checklist(region.name, region.countries, {..._chosen});
              if (chosen != null && chosen.isNotEmpty && mounted) setState(() => _chosen = chosen);
            },
            child: Text(texts.countryCount(_chosen.length))),
        TickField(label: texts.optionalStop, value: _isOptional, onChanged: (value) => setState(() => _isOptional = value)),
      ],
    );
  }
}

/// Adds up what a traveller does in a day. Every figure can be changed.
class _Estimator extends StatefulWidget {
  const _Estimator({required this.days});

  final int days;

  @override
  State<_Estimator> createState() => _EstimatorState();
}

class _EstimatorState extends State<_Estimator> {
  final _form = GlobalKey<FormState>();

  /// Hours a day, and megabytes an hour.
  late final _rows = [
    for (final (name, hours, megabytes) in <(String Function(Texts), String, String)>[
      ((texts) => texts.useMaps, '1', '10'), ((texts) => texts.useBrowsing, '1', '60'), ((texts) => texts.useSocial, '1', '150'),
      ((texts) => texts.useMusic, '0', '70'), ((texts) => texts.useCalls, '0', '600'), ((texts) => texts.useVideo, '0', '1000'),
    ])
      (name, TextEditingController(text: hours), TextEditingController(text: megabytes)),
  ];
  late final _days = TextEditingController(text: '${widget.days}');

  @override
  void dispose() {
    for (final (_, hours, megabytes) in _rows) {
      hours.dispose();
      megabytes.dispose();
    }
    _days.dispose();
    super.dispose();
  }

  static double? _number(String text, double most) {
    final number = RegExp(r'^\d{1,5}([.,]\d{1,2})?$').hasMatch(text.trim()) ? double.parse(text.trim().replaceAll(',', '.')) : null;
    return number == null || number > most ? null : number;
  }

  /// For the whole trip, or null while a figure is missing.
  int? get _total {
    final days = _number(_days.text, mostTripDays.toDouble());
    var daily = 0.0;
    for (final (_, hours, megabytes) in _rows) {
      final (time, rate) = (_number(hours.text, 24), _number(megabytes.text, 20000));
      if (time == null || rate == null) return null;
      daily += time * rate;
    }
    return days == null ? null : (daily * days).ceil();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    Widget box(String label, TextEditingController controller, double most, {double least = 0}) => LabelledField(
          label: label, controller: controller, keyboard: const TextInputType.numberWithOptions(decimal: true), maxLength: 7,
          validator: (value) => switch (_number(value, most)) { final number? when number >= least => null, _ => texts.errorNumber });
    return Form(
      key: _form,
      child: ListenableBuilder(
        listenable: Listenable.merge([_days, for (final (_, hours, megabytes) in _rows) ...[hours, megabytes]]),
        builder: (context, _) {
          final total = _total;
          return FormDialog(
            title: texts.estimateTitle, action: texts.useEstimate, isBusy: false,
            onSend: () { if (_form.currentState!.validate() && total != null && total > 0) Navigator.pop(context, total); },
            children: [
              box(texts.numberOfDays, _days, mostTripDays.toDouble(), least: 1),
              for (final (name, hours, megabytes) in _rows)
                Semantics(
                  container: true, label: name(texts), explicitChildNodes: true,
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
                    ExcludeSemantics(child: Text(name(texts), style: context.type.titleMedium)),
                    FieldRow.short([box(texts.hoursPerDay, hours, 24), box(texts.megabytesPerHour, megabytes, 20000)], align: WrapCrossAlignment.start),
                  ])),
              Semantics(liveRegion: true, child: Text(total == null ? '–' : megabytesText(context, total), style: context.type.headlineSmall)),
            ],
          );
        },
      ),
    );
  }
}

/// One way to cover the trip, with what each plan in it is for.
class _OptionCard extends StatelessWidget {
  const _OptionCard(this.places, this.results, this.match, this.option, {required this.wanted, required this.action, this.ports});

  final EsimPlaces places;
  final EsimResults results;
  final EsimMatch match;
  final EsimOption option;

  /// The countries of the trip.
  final Set<String> wanted;

  /// Where the ship calls, on a cruise.
  final List<EsimStop>? ports;

  /// Chooses or buys it.
  final Widget action;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final missing = {for (final gap in option.gaps) gap.place};
    final coverage = wanted.length > 1 ? texts.coversOf(wanted.difference(missing).length, wanted.length) : option.coversTrip ? texts.coversAll : texts.coversPart;
    return Panel(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
        Wrap(spacing: 12, crossAxisAlignment: WrapCrossAlignment.end, children: [
          Text(moneyText(context, option.price), style: context.type.headlineSmall),
          if (match.count > 1) ...[
            Text(texts.perDevice), Text(texts.totalOf(moneyText(context, option.total)), style: context.type.titleMedium),
          ],
        ]),
        Wrap(spacing: 8, runSpacing: 8, children: [
          option.coversTrip ? Tag.good(coverage, icon: Icons.check_circle_outline) : Tag.caution(coverage, icon: Icons.error_outline),
          Tag([texts.installCount(option.installations), if (option.bundles.length > option.installations) texts.planCount(option.bundles.length)].join(' · '),
              icon: Icons.sim_card_outlined, color: Brand.muted, fill: Brand.white),
          if (ports != null) Tag.caution(texts.inPortOnly, icon: Icons.directions_boat_outlined),
        ]),
        for (final bundle in option.bundles)
          if (results.plans[bundle.planId] case final plan?) _BundleRow(places, plan, bundle, start: results.start),
        if (ports case final ports?) _Ports(places, ports, option.gaps, start: results.start)
        else if (option.gaps.isNotEmpty) _Gaps(places, option.gaps, start: results.start),
        action,
      ]),
    );
  }
}

/// "9 Jan – 12 Jan", or the days by number while the trip has no dates.
String daysText(BuildContext context, DateTime? start, int first, int last) {
  final texts = context.texts;
  if (start == null) return first == last ? texts.dayNumber('$first') : texts.dayNumbers('$first', '$last');
  String day(int number) => shortDate(context, DateTime(start.year, start.month, start.day + number - 1));
  return first == last ? day(first) : '${day(first)} – ${day(last)}';
}

/// The first few names, and how many more there are.
String placeNames(BuildContext context, EsimPlaces places, List<String> codes) {
  const most = 8;
  final names = [for (final code in codes) places.nameOf(code)]..sort();
  return names.length <= most ? names.join(', ') : context.texts.andMore(names.take(most).join(', '), names.length - most);
}

class _BundleRow extends StatelessWidget {
  const _BundleRow(this.places, this.plan, this.bundle, {required this.start});

  final EsimPlaces places;
  final EsimPlan plan;
  final EsimBundle bundle;
  final DateTime? start;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
        const Divider(),
        Text(asWritten(context, plan.name), style: context.type.titleMedium),
        PlanFacts(plan),
        Text('${daysText(context, start, bundle.firstDay, bundle.lastDay)} · ${placeNames(context, places, bundle.places)}'),
        Text(context.texts.worksIn(plan.placeCount), style: context.font(16, color: Brand.muted)),
        if (PlanTags.hasAny(plan)) PlanTags(plan),
        DetailsButton(plan),
      ]);
}

/// Each port, and whether the plans work there.
class _Ports extends StatelessWidget {
  const _Ports(this.places, this.stops, this.gaps, {required this.start});

  final EsimPlaces places;
  final List<EsimStop> stops;
  final List<EsimGap> gaps;
  final DateTime? start;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      const Divider(),
      for (final EsimStop(:port, places: codes, :dates) in stops)
        if (gaps.where((gap) => codes.contains(gap.place) && _isDuring(gap, dates)).firstOrNull case final gap)
          MergeSemantics(
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
              Icon(gap == null ? Icons.check_circle_outline : Icons.error_outline, size: 22, color: gap == null ? Brand.ok : Brand.caution),
              Expanded(
                child: Text([
                  port == null ? places.nameOf(codes.single) : _portName(port), if (dates != null) _datesText(context, dates), if (gap != null) gapText(texts, gap.reason),
                ].join(' · '), semanticsLabel: gap == null ? null : '${texts.notCovered}: ${port == null ? places.nameOf(codes.single) : _portName(port)}. ${gapText(texts, gap.reason)}')),
            ]),
          ),
    ]);
  }

  bool _isDuring(EsimGap gap, DateTimeRange? dates) {
    final start = this.start;
    if (start == null || dates == null) return true;
    DateTime day(int number) => DateTime(start.year, start.month, start.day + number - 1);
    return !day(gap.lastDay).isBefore(dates.start) && !day(gap.firstDay).isAfter(dates.end);
  }
}

String _datesText(BuildContext context, DateTimeRange dates) =>
    dates.start == dates.end ? shortDate(context, dates.start) : '${shortDate(context, dates.start)} – ${shortDate(context, dates.end)}';

/// What is not covered, when, and why.
class _Gaps extends StatelessWidget {
  const _Gaps(this.places, this.gaps, {required this.start});

  final EsimPlaces places;
  final List<EsimGap> gaps;
  final DateTime? start;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    // Countries with the same days and reason go together.
    final alike = <(int, int, String), List<String>>{};
    for (final gap in gaps) {
      (alike[(gap.firstDay, gap.lastDay, gapText(texts, gap.reason))] ??= []).add(gap.place);
    }
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      Text(texts.notCovered, style: context.type.titleSmall),
      for (final MapEntry(key: (first, last, reason), value: codes) in alike.entries)
        MergeSemantics(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(placeNames(context, places, codes), style: context.font(17, weight: 650)),
            Text('${daysText(context, start, first, last)} · $reason', style: context.font(16, color: Brand.muted)),
          ]),
        ),
    ]);
  }
}
