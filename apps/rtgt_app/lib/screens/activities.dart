import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../activities.dart';
import '../api.dart';
import '../booking.dart';
import '../fields.dart';
import '../flight_view.dart';
import '../hotel_view.dart';
import '../photos.dart';
import '../theme.dart';
import '../widgets.dart';
import 'search.dart';

/// Finds something to do on one trip.
class ActivitySearchPage extends StatelessWidget {
  const ActivitySearchPage({super.key, required this.tripId});

  final String tripId;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        BackLink(context.texts.backToTrip, () => context.go('/trips/$tripId')), const SizedBox(height: 12),
        Heading(context.texts.activities, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 24),
        Loaded(load: () => context.session.api.trip(tripId), builder: (context, trip, _) => _Search(trip)),
      ]);
}

class _Search extends StatefulWidget {
  const _Search(this.trip);

  final Trip trip;

  @override
  State<_Search> createState() => _SearchState();
}

typedef _Asked = ({String place, DateTimeRange? dates});

class _SearchState extends State<_Search> with Sending {
  late String _destination = widget.trip.destination ?? '';
  Place? _place;
  late DateTimeRange? _dates = datesOf(widget.trip);
  List<Activity>? _found;

  /// What the results are for, whatever has been changed in the form since.
  _Asked _asked = (place: '', dates: null);
  late _Asked _asking;

  Future<void> _search() => send(() async {
        final asked = (place: _destination.trim(), dates: _dates);
        setState(() => _asking = asked);
        final found = await context.session.api.searchActivities(destination: asked.place, placeId: _place?.id, from: asked.dates!.start, to: asked.dates!.end);
        if (mounted) setState(() { _found = found; _asked = asked; });
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final asked = isBusy ? _asking : _asked;
    String days(DateTimeRange dates) => '${shortDate(context, dates.start)} – ${shortDate(context, dates.end)}';
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Form(
        key: form,
        child: SearchPanel(
          isBusy: isBusy, error: error, found: _found, summary: [ownDirection(context, asked.place), if (asked.dates case final dates?) days(dates)].join(' · '),
          children: [
            FieldRow([
              SuggestField<Place>(
                label: texts.whereTo, initialText: _destination, search: context.session.api.places, show: (place) => place.name, detail: (place) => place.region, acceptsText: true,
                onChanged: (place, text) { _place = place; _destination = text; }),
              PickField<DateTimeRange>(
                label: texts.dates, empty: texts.chooseDates, value: _dates, error: texts.errorDates, onPicked: (dates) => setState(() => _dates = dates),
                show: (dates) => context.isWide ? tripDates(context, dates.start, dates.end) : days(dates),
                pick: () => showDateRangePicker(context: context, firstDate: bookableDays().$1, lastDate: bookableDays().$2, initialDateRange: _dates)),
            ]),
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ],
        ),
      ),
      SearchResults(isBusy: isBusy, count: _found?.length, children: [
        for (final activity in _found ?? const <Activity>[])
          Padding(
            key: ValueKey(activity.id), padding: const EdgeInsets.only(bottom: 16),
            child: _Card(activity, onOpen: () => context.push('/trips/${widget.trip.id}/activities/${activity.id}?day=${dayOf(_asked.dates!.start)}'))),
      ]),
    ]);
  }
}

class _Card extends StatelessWidget {
  const _Card(this.activity, {required this.onOpen});

  final Activity activity;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final facts = activityFacts(context, activity);
    final hasPicture = pictureAddress(context.session.api.base, activity.photo) != null;
    final action = MergeSemantics(child: Semantics(label: activity.title, child: SunButton(label: texts.choose, onPressed: onOpen)));
    return Panel(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
        Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
          if (hasPicture) SizedBox(width: 96, height: 96, child: ClipRRect(borderRadius: BorderRadius.circular(12), child: HotelPicture(activity.photo, isSmall: true)))
          else const PictureBox.icon(Icons.local_activity_outlined),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Heading(ownDirection(context, activity.title), style: context.type.titleLarge),
              if (facts.isNotEmpty) Text(facts.join(' · '), style: context.font(16, color: Brand.muted)),
            ]),
          ),
        ]),
        if (activity.summary case final summary?) Text(ownDirection(context, summary), maxLines: 3, overflow: TextOverflow.ellipsis),
        if (activity.price case final price?)
          PriceRow(price, name: activity.title, action: texts.choose, onChoose: onOpen, isLowest: true)
        else
          action,
      ]),
    );
  }
}

/// One activity: what it is, then who comes, on which day, and when it starts.
class ActivityPage extends StatelessWidget {
  const ActivityPage({super.key, required this.tripId, required this.id, this.from});

  final String tripId;
  final String id;

  /// The first day that was searched for.
  final DateTime? from;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        BackLink(context.texts.back, () => context.canPop() ? context.pop() : context.go('/trips/$tripId/activities')), const SizedBox(height: 12),
        Loaded(load: () => context.session.api.activity(id), builder: (context, activity, _) => _Details(activity, tripId: tripId, from: from)),
      ]);
}

class _Details extends StatelessWidget {
  const _Details(this.activity, {required this.tripId, required this.from});

  final ActivityDetails activity;
  final String tripId;
  final DateTime? from;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final facts = activityFacts(context, activity);
    final photos = [for (final photo in activity.photos) if (pictureAddress(context.session.api.base, photo) != null) photo];
    Widget words(String text) => Text(ownDirection(context, text));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Heading(ownDirection(context, activity.title), style: context.isWide ? context.type.displaySmall : null),
      if (facts.isNotEmpty) Text(facts.join(' · '), style: context.font(17, color: Brand.muted)),
      const SizedBox(height: 16),
      if (photos.isNotEmpty) ...[PhotoWall(photos), const SizedBox(height: 28)],
      if (activity.canBook) _Times(activity, tripId: tripId, from: from) else Panel(child: SizedBox(width: double.infinity, child: Text(texts.notAvailable, style: context.type.titleMedium))),
      const SizedBox(height: 20),
      Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
            for (final paragraph in activity.description) words(paragraph),
            if (activity.highlights.isNotEmpty) Folded(texts.highlights, shown: 6, [for (final line in activity.highlights) TickedLine(line)]),
            if (activity.included.isNotEmpty) Folded(texts.included, shown: 8, [for (final line in activity.included) TickedLine(line)]),
            for (final (title, lines) in [
              (texts.notIncluded, activity.excluded), (texts.meetingPoint, activity.meetingPoint), (texts.whatToBring, activity.itemsToBring), (texts.notAllowed, activity.notAllowed),
              (texts.notSuitableFor, activity.notSuitableFor), (texts.goodToKnow, activity.goodToKnow),
            ])
              if (lines.isNotEmpty) Folded(title, shown: 8, [for (final line in lines) words(line)]),
            if (activity.cancellation case final terms?) Folded(texts.cancellationTerms, [words(terms)]),
          ]),
        ),
      ),
    ]);
  }
}

class _Times extends StatefulWidget {
  const _Times(this.activity, {required this.tripId, required this.from});

  final ActivityDetails activity;
  final String tripId;
  final DateTime? from;

  @override
  State<_Times> createState() => _TimesState();
}

class _TimesState extends State<_Times> with Sending {
  late final _people = {for (final kind in widget.activity.tickets) kind.category: 0};
  late DateTime _day = widget.activity.days.firstWhere((day) => !day.isBefore(widget.from ?? day), orElse: () => widget.activity.days.first);
  List<ActivityOption>? _options;

  /// Who and which day the times are for, whatever has been changed since.
  int _count = 0;
  List<TicketsFor> _tickets = const [];

  /// What is being asked. An earlier answer is for other people or another day.
  int _asking = 0;

  @override
  void initState() {
    super.initState();
    final ActivityDetails(:tickets, :minPeople) = widget.activity;
    final first = tickets.where((kind) => !kind.needsCompany && (kind.maxAge ?? 150) >= 18).firstOrNull ?? tickets.first;
    _people[first.category] = minPeople;
  }

  int get _total => _people.values.fold(0, (sum, count) => sum + count);

  void _change(VoidCallback change) => setState(() {
        change();
        _options = null;
        _asking++;
        error = null;
      });

  Future<void> _find() => send(() async {
        final asking = ++_asking;
        final people = {..._people};
        final tickets = [for (final kind in widget.activity.tickets) if (people[kind.category]! > 0) (label: '${kind.name}: ${people[kind.category]}', minAge: kind.minAge, maxAge: kind.maxAge)];
        final options = await context.session.api.activityTimes(widget.activity.id, _day, people);
        if (!mounted || asking != _asking) return;
        setState(() {
          _options = options;
          _count = people.values.fold(0, (sum, count) => sum + count);
          _tickets = tickets;
        });
      });

  void _choose(Slot slot) => context.push('/trips/${widget.tripId}/checkout', extra: Choice(
      offerId: slot.offerId!, product: Product.activity, title: '${widget.activity.title}, ${dateText(context, slot.starts)}, ${clockText(context, slot.starts)}', price: slot.price!,
      adults: _count, tickets: _tickets));

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final ActivityDetails(:tickets, :days, :minPeople, :maxPeople) = widget.activity;
    final options = _options;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Panel(
        color: Brand.skyPale,
        child: Form(
          key: form,
          child: SizedBox(
            width: double.infinity,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
              FieldRow([
                for (final kind in tickets)
                  CountField(
                    label: kind.label(context), value: _people[kind.category]!, most: _people[kind.category]! + (maxPeople - _total).clamp(0, maxPeople),
                    onChanged: (value) => _change(() => _people[kind.category] = value)),
                PickField<DateTime>(
                  label: texts.date, empty: texts.chooseDate, value: _day, show: (day) => context.isWide ? dateText(context, day) : shortDate(context, day, withWeekday: true),
                  onPicked: (day) => _change(() => _day = day),
                  pick: () => showDatePicker(
                    context: context, firstDate: days.first, lastDate: days.last, initialDate: _day, selectableDayPredicate: (day) => days.any((open) => DateUtils.isSameDay(open, day)))),
              ]),
              if (error != null) ErrorNote(error),
              SunButton(label: texts.seeTimes, icon: Icons.schedule, onPressed: _total < minPeople ? null : _find, isBusy: isBusy),
            ]),
          ),
        ),
      ),
      if (options != null) ...[
        const SizedBox(height: 16),
        if (options.every((option) => option.slots.isEmpty)) Panel(child: SizedBox(width: double.infinity, child: Text(texts.noTimes, style: context.type.titleMedium))),
        for (final option in options)
          if (option.slots.isNotEmpty) Padding(key: ValueKey(option.id), padding: const EdgeInsets.only(bottom: 16), child: _OptionCard(option, activity: widget.activity.title, onChoose: _choose)),
      ],
    ]);
  }
}

class _OptionCard extends StatelessWidget {
  const _OptionCard(this.option, {required this.activity, required this.onChoose});

  final ActivityOption option;
  final String activity;
  final ValueChanged<Slot> onChoose;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Panel(
      child: SizedBox(
        width: double.infinity,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
          Heading(ownDirection(context, option.title.isEmpty ? activity : option.title), style: context.type.titleLarge),
          if (option.length case final length?) Text(activityLength(context, length), style: context.font(16, color: Brand.muted)),
          for (final paragraph in option.description) Text(ownDirection(context, paragraph)),
          if (option.meetingPoint case final place?) Fact(texts.meetingPoint, [place]),
          for (final slot in option.slots) ...[
            const Divider(),
            Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 6, children: [
              Text(clockText(context, slot.starts), style: context.type.titleMedium),
              if (slot case (starts: _, price: final price?, offerId: _?))
                PriceRow(price, name: '${clockText(context, slot.starts)}, ${moneyText(context, price)}', action: texts.choose, onChoose: () => onChoose(slot))
              else
                Text(texts.soldOut, style: context.font(17, color: Brand.muted)),
            ]),
          ],
        ]),
      ),
    );
  }
}
