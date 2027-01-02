import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../theme.dart';
import '../widgets.dart';
import 'bookings.dart';
import 'trip_esims.dart';

class TripsPage extends StatelessWidget {
  const TripsPage({super.key});

  @override
  Widget build(BuildContext context) {
    final api = context.session.api;
    final texts = context.texts;
    return Loaded(load: api.trips, builder: (context, trips, reload) {
      Future<void> add() async {
        final trip = await showDialog<Trip>(context: context, builder: (_) => _NewTripDialog(api: api));
        if (trip != null && context.mounted) context.go('/trips/${trip.id}');
      }

      final button = SunButton(label: texts.newTrip, icon: Icons.add, onPressed: add);
      final [current, archived] = [for (final flag in [false, true]) trips.where((trip) => trip.isArchived == flag).toList()];
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        PageTitle(texts.yourTrips, action: current.isEmpty ? null : button),
        if (current.isEmpty) EmptyScene(scene: 'empty', message: texts.noTrips, action: button) else TripGrid(current),
        if (archived.isNotEmpty) ...[
          const SizedBox(height: 40), Heading(texts.archived, style: context.type.headlineSmall), const SizedBox(height: 16), TripGrid(archived),
        ],
      ]);
    });
  }
}

/// A page's heading with its main action beside it, or below it when there is no room.
class PageTitle extends StatelessWidget {
  const PageTitle(this.title, {super.key, this.action});

  final String title;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 24),
        child: SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 14, children: [
            Heading(title, style: context.isWide ? context.type.displaySmall : null), ?action,
          ]),
        ),
      );
}

class TripGrid extends StatelessWidget {
  const TripGrid(this.trips, {super.key});

  final List<Trip> trips;

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (context, size) {
        const gap = 16.0;
        final columns = (size.maxWidth / 340).floor().clamp(1, 3);
        final width = (size.maxWidth - gap * (columns - 1)) / columns;
        return Wrap(spacing: gap, runSpacing: gap, children: [
          for (final trip in trips)
            SizedBox(
              width: width,
              child: Panel(
                color: trip.isArchived ? Brand.white : Brand.skyPale, onTap: () => context.go('/trips/${trip.id}'),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(trip.title, style: context.type.titleLarge, maxLines: 2, overflow: TextOverflow.ellipsis), const SizedBox(height: 10),
                  TripFacts(trip),
                ]),
              ),
            ),
        ]);
      });
}

class TripFacts extends StatelessWidget {
  const TripFacts(this.trip, {super.key});

  final Trip trip;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (trip.destination case final destination?) _Fact(Icons.place_outlined, destination),
        _Fact(Icons.calendar_today_outlined, tripDates(context, trip.start, trip.end)),
      ]);
}

class _Fact extends StatelessWidget {
  const _Fact(this.icon, this.text);

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Icon(icon, size: 19, color: Brand.muted), const SizedBox(width: 8), Flexible(child: Text(text, style: context.font(16, color: Brand.muted))),
        ]),
      );
}

class _NewTripDialog extends StatefulWidget {
  const _NewTripDialog({required this.api});

  final Api api;

  @override
  State<_NewTripDialog> createState() => _NewTripDialogState();
}

class _NewTripDialogState extends State<_NewTripDialog> with Sending {
  final _title = TextEditingController();
  final _destination = TextEditingController();
  DateTimeRange? _dates;

  @override
  void dispose() {
    _title.dispose();
    _destination.dispose();
    super.dispose();
  }

  Future<void> _choose() async {
    final today = DateUtils.dateOnly(DateTime.now());
    final chosen = await showDateRangePicker(
      context: context, firstDate: today, lastDate: DateTime(today.year + 3, today.month, today.day), initialDateRange: _dates);
    if (chosen != null && mounted) setState(() => _dates = chosen);
  }

  Future<void> _save() async {
    late Trip trip;
    final destination = _destination.text.trim();
    final isSaved = await send(() async => trip = await widget.api.createTrip(
        title: _title.text.trim(), destination: destination.isEmpty ? null : destination, start: _dates?.start, end: _dates?.end));
    if (isSaved && mounted) Navigator.pop(context, trip);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(title: texts.newTrip, action: texts.save, onSend: _save, isBusy: isBusy, error: error, children: [
        LabelledField(label: texts.tripName, controller: _title, validator: notBlank, autofocus: true, maxLength: 120),
        LabelledField(label: texts.optional(texts.destination), controller: _destination, maxLength: 160, capitalise: true),
        Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(texts.optional(texts.dates), style: context.type.titleSmall), const SizedBox(height: 6),
          Row(children: [
            Flexible(
              child: OutlinedButton.icon(
                onPressed: _choose, icon: const Icon(Icons.calendar_today_outlined, size: 19),
                label: Text(_dates == null ? texts.chooseDates : tripDates(context, _dates!.start, _dates!.end)),
              ),
            ),
            if (_dates != null) IconButton(tooltip: texts.clearDates, icon: const Icon(Icons.close), onPressed: () => setState(() => _dates = null)),
          ]),
        ]),
      ]),
    );
  }
}

class TripPage extends StatelessWidget {
  const TripPage({super.key, required this.id});

  final String id;

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    final api = session.api;
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.trips, () => context.go('/trips')),
      const SizedBox(height: 12),
      Loaded(load: () => (api.trip(id), api.bookings(id), tripOrders(session, id)).wait.onError<ParallelWaitError<dynamic, (AsyncError?, AsyncError?, AsyncError?)>>(
          (error, _) => throw (error.errors.$1 ?? error.errors.$2 ?? error.errors.$3)!.error), builder: (context, found, reload) {
        final (trip, all, orders) = found;
        final isOver = trip.end?.isBefore(DateUtils.dateOnly(DateTime.now())) ?? false;
        final canBuyEsims = session.esimsEnabled && !trip.isArchived && !isOver;
        final bookings = all.where((booking) => booking.state != BookingState.unfinished && booking.state != BookingState.expired);
        return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Panel(
          color: Brand.skyLight, padding: const EdgeInsets.all(28),
          child: Row(children: [
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Heading(trip.title, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 16), TripFacts(trip),
                if (trip.isArchived) ...[const SizedBox(height: 12), Text(texts.archived, style: context.type.titleSmall)],
              ]),
            ),
            if (context.isWide) const Scene('trip', height: 230),
          ]),
        ),
        if (!trip.isArchived) ...[
          const SizedBox(height: 24),
          Wrap(spacing: 12, runSpacing: 12, children: [
            if (session.hotelsEnabled && session.flightsEnabled && !bookings.any((booking) => !booking.isActivity && booking.state.isStanding))
              SunButton(label: texts.stayAndFlight, icon: Icons.luggage_outlined, onPressed: () => context.go('/trips/$id/stays?$bothParameter')),
            if (session.hotelsEnabled) SunButton(label: texts.findStay, icon: Icons.hotel_outlined, onPressed: () => context.go('/trips/$id/stays')),
            if (session.flightsEnabled) SunButton(label: texts.findFlight, icon: Icons.flight, onPressed: () => context.go('/trips/$id/flights')),
            if (session.activitiesEnabled) SunButton(label: texts.findActivity, icon: Icons.local_activity_outlined, onPressed: () => context.go('/trips/$id/activities')),
          ]),
        ],
        if (bookings.isNotEmpty) ...[
          const SizedBox(height: 36), Heading(texts.bookings, style: context.type.headlineSmall), const SizedBox(height: 16),
          for (final booking in bookings) Padding(padding: const EdgeInsets.only(bottom: 12), child: BookingCard(booking)),
          TripTotal(bookings),
        ],
        if (orders.isNotEmpty || canBuyEsims) ...[const SizedBox(height: 36), TripEsims(id, orders, canBuy: canBuyEsims)],
        if (!trip.isArchived) ...[
          const SizedBox(height: 24),
          OutlinedButton(
            onPressed: () async {
              if (!await confirm(context, title: texts.archiveTripQuestion, action: texts.archiveTrip)) return;
              try {
                await api.archiveTrip(id);
                if (context.mounted) context.go('/trips');
              } on ApiFailure catch (failure) {
                if (context.mounted) context.say(failureText(texts, failure));
              }
            },
            child: Text(texts.archiveTrip),
          ),
        ],
      ]);
      }),
    ]);
  }
}
