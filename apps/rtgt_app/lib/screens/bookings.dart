import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../flight_view.dart';
import '../hotel_view.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../widgets.dart';

String stateText(Texts texts, BookingState state) => switch (state) {
      BookingState.booked => texts.statusBooked,
      BookingState.confirming => texts.statusConfirming,
      BookingState.unpaid || BookingState.unfinished => texts.statusUnpaid,
      BookingState.checking => texts.statusChecking,
      BookingState.failed => texts.statusFailed,
      BookingState.cancelled => texts.statusCancelled,
      BookingState.expired => texts.statusExpired,
    };

class _State extends StatelessWidget {
  const _State(this.state);

  final BookingState state;

  @override
  Widget build(BuildContext context) {
    final (icon, color) = switch (state) {
      BookingState.booked => (Icons.check_circle_outline, Brand.ok),
      BookingState.failed || BookingState.cancelled || BookingState.expired => (Icons.cancel_outlined, Brand.error),
      _ => (Icons.schedule, Brand.blue),
    };
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Icon(icon, size: 21, color: color), const SizedBox(width: 8),
      Flexible(child: Text(stateText(context.texts, state), style: context.font(17, weight: 750, color: color))),
    ]);
  }
}

/// What was booked, in the order people read it: what, when, then the conditions.
class BookingDetails extends StatelessWidget {
  const BookingDetails(this.booking, {super.key});

  final Booking booking;

  @override
  Widget build(BuildContext context) {
    final Booking(:title, :lines, :travellers) = booking;
    final people = Fact(context.texts.travellers, travellers);
    if (booking.flight case final flight?) {
      return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
        FlightView(flight),
        if (flight.fare == null) FactGrid(minimumWidth: 220, [for (final line in lines) if (line.kind == 'terms') Fact(line.label, line.values)]),
        const Divider(), people,
      ]);
    }
    if (title == null) return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [Text(booking.detail), people]);
    Widget group(String kind) => FactGrid(minimumWidth: booking.isFlight ? 220 : 120, [
          for (final line in lines) if (line.kind == kind) Fact(line.label, line.values),
          if (kind == 'time') people,
        ]);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
      Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(ownDirection(context, title), style: context.type.titleLarge),
        for (final line in lines) if (line.kind == 'room') Text(ownDirection(context, line.values.join(', ')), style: context.font(17)),
      ]),
      group('time'), group('terms'),
    ]);
  }
}

/// A label and an amount at either end of a line.
class AmountRow extends StatelessWidget {
  const AmountRow(this.label, this.amount, {super.key, this.isMain = false});

  final String label;
  final String amount;
  final bool isMain;

  @override
  Widget build(BuildContext context) => MergeSemantics(
        child: SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, children: [
            Text(label, style: context.type.titleMedium), Text(amount, style: isMain ? context.type.headlineSmall : context.type.titleMedium),
          ]),
        ),
      );
}

/// What a trip costs so far, and what is still to be paid.
class TripTotal extends StatelessWidget {
  const TripTotal(this.bookings, {super.key});

  final Iterable<Booking> bookings;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final booked = totalOf(bookings.where((booking) => const {BookingState.booked, BookingState.confirming, BookingState.checking}.contains(booking.state)));
    final unpaid = totalOf(bookings.where((booking) => booking.state == BookingState.unpaid));
    if (booked.isEmpty && unpaid.isEmpty) return const SizedBox.shrink();
    Widget row(String label, List<Money> amounts, TextStyle? style) => MergeSemantics(
          child: SizedBox(
            width: double.infinity,
            child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, children: [
              Text(label, style: context.type.titleMedium),
              Column(crossAxisAlignment: CrossAxisAlignment.end, children: [for (final amount in amounts) Text(moneyText(context, amount), style: style)]),
            ]),
          ),
        );
    return Panel(
      color: Brand.skyPale,
      child: Column(spacing: 8, children: [
        if (booked.isNotEmpty) row(texts.tripTotal, booked, context.type.headlineSmall),
        if (unpaid.isNotEmpty) row(texts.statusUnpaid, unpaid, context.type.titleMedium),
      ]),
    );
  }
}

/// One booking in a trip's list. Bags and conditions are on its own page.
class BookingCard extends StatelessWidget {
  const BookingCard(this.booking, {super.key});

  final Booking booking;

  @override
  Widget build(BuildContext context) {
    final Booking(:flight, :title, :lines) = booking;
    final room = [for (final line in lines) if (line.kind == 'room') ...line.values].join(', ');
    final when = [
      if (flight != null)
        for (final leg in flight.legs) ShortWay(leg)
      else
        for (final line in lines)
          if (line.kind == 'time')
            Text.rich(TextSpan(children: [
              TextSpan(text: '${line.label}  ', style: context.font(16, color: Brand.muted)),
              TextSpan(text: [for (final value in line.values) ownDirection(context, value)].join(' · '), style: context.font(16, weight: 600)),
            ])),
    ];
    return Panel(
      onTap: () => context.go('/bookings/${booking.id}'),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
        Row(spacing: 14, children: [
          flight != null ? AirlineLogo(flight.carrierCode) : PictureBox.icon(booking.isFlight ? Icons.flight_takeoff : Icons.hotel_outlined),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              if (title == null)
                Text(booking.detail, maxLines: 3, overflow: TextOverflow.ellipsis)
              else
                Text(ownDirection(context, flight?.carrier ?? title), style: context.type.titleMedium),
              if (room.isNotEmpty) Text(ownDirection(context, room), style: context.font(16)),
            ]),
          ),
        ]),
        if (when.isNotEmpty) Wrap(spacing: 40, runSpacing: flight != null ? 12 : 2, children: when),
        const Divider(),
        SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 4, children: [
            _State(booking.state), Text(moneyText(context, booking.total), style: context.type.titleMedium),
          ]),
        ),
      ]),
    );
  }
}

class BookingPage extends StatelessWidget {
  const BookingPage({super.key, required this.id});

  final String id;

  @override
  Widget build(BuildContext context) =>
      Loaded(load: () => context.session.api.booking(id), builder: (context, booking, reload) => _BookingView(booking, reload: reload));
}

class _BookingView extends StatefulWidget {
  const _BookingView(this.booking, {required this.reload});

  final Booking booking;
  final Future<void> Function() reload;

  @override
  State<_BookingView> createState() => _BookingViewState();
}

class _BookingViewState extends State<_BookingView> with Sending {
  Timer? _timer;
  int _checks = 0;
  Hotel? _hotel;
  bool _isHotelAsked = false;

  @override
  void initState() {
    super.initState();
    _watch();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    unawaited(_findHotel());
  }

  @override
  void didUpdateWidget(_BookingView old) {
    super.didUpdateWidget(old);
    _watch();
    unawaited(_findHotel());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  /// The booking stands without these details, so a failure is not shown.
  Future<void> _findHotel() async {
    if (_isHotelAsked || widget.booking.isFlight || widget.booking.state != BookingState.booked) return;
    _isHotelAsked = true;
    try {
      final hotel = await context.session.api.bookedHotel(widget.booking);
      if (mounted) setState(() => _hotel = hotel);
    } on ApiFailure {
      _isHotelAsked = false;
    }
  }

  /// Most bookings settle within a minute. The rest are reported by email.
  void _watch() {
    _timer?.cancel();
    if (widget.booking.state != BookingState.confirming || _checks >= 40) return;
    _timer = Timer(const Duration(seconds: 5), () {
      _checks++;
      unawaited(widget.reload());
    });
  }

  Future<void> _payNow() => send(() async {
        final session = context.session;
        await session.openPage(await session.api.paymentPage(widget.booking.id));
      }, checksForm: false);

  Future<void> _cancel() async {
    final api = context.session.api;
    final texts = context.texts;
    late final CancellationQuote quote;
    if (!await send(() async => quote = await api.quoteCancellation(widget.booking), checksForm: false) || !mounted) return;
    if (!quote.canCancel) return setState(() => error = texts.errorCannotCancel);
    String money(double amount) => moneyText(context, Money(quote.currency ?? widget.booking.total.currency, amount));
    final refund = switch (quote.refund) {
      null => texts.refundNotKnown,
      0 => texts.refundNone,
      final amount => quote.isEstimate ? texts.refundEstimate(money(amount)) : texts.refundWouldBe(money(amount)),
    };
    final fee = quote.fee ?? 0;
    final agreed = await confirm(context, title: texts.cancelBookingQuestion, keep: texts.keepBooking, action: texts.cancelBooking,
        detail: [refund, if (fee > 0) texts.cancellationFee(money(fee))].join('\n'));
    if (!agreed || !mounted) return;
    late final Booking after;
    if (!await send(() async => after = await api.cancelBooking(widget.booking, quote.refund), checksForm: false)) return;
    if (mounted && after.state != BookingState.cancelled) context.say(texts.cancellationAsked);
    await widget.reload();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final booking = widget.booking;
    final state = booking.state;
    final refund = booking.refund;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.backToTrip, () => context.go('/trips/${booking.tripId}')), const SizedBox(height: 12),
      Panel(
        color: Brand.skyLight, padding: const EdgeInsets.all(28),
        child: Row(children: [
          Expanded(
            child: Semantics(
              liveRegion: true,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(booking.isFlight ? texts.flight : texts.stay, style: context.type.titleSmall), const SizedBox(height: 6),
                Heading(stateText(texts, state), style: context.isWide ? context.type.displaySmall : null),
                if (state == BookingState.confirming || state == BookingState.checking) ...[const SizedBox(height: 14), Text(texts.doNotPayAgain)],
                if (state == BookingState.failed) ...[const SizedBox(height: 14), Text(texts.notCharged)],
                if (state == BookingState.confirming) ...[const SizedBox(height: 18), const SizedBox(width: 240, child: LinearProgressIndicator())],
              ]),
            ),
          ),
          if (context.isWide) Scene(booking.isFlight ? 'flight' : 'hotel', height: 190),
        ]),
      ),
      const SizedBox(height: 20),
      Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            BookingDetails(booking),
            const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
            AmountRow(texts.total, moneyText(context, booking.total), isMain: true),
            if (refund != null)
              refund.paid != null
                  ? AmountRow(texts.refundPaid, moneyText(context, Money(refund.currency, refund.paid!)))
                  : AmountRow(texts.refundOwed, refund.amount == null ? texts.amountUnknown : moneyText(context, Money(refund.currency, refund.amount!))),
          ]),
        ),
      ),
      if (_hotel case final hotel? when !hotel.isEmpty) ...[
        const SizedBox(height: 20), Panel(child: SizedBox(width: double.infinity, child: HotelView(hotel))),
      ],
      const SizedBox(height: 24), ErrorNote(error),
      Wrap(spacing: 12, runSpacing: 12, children: [
        if (state == BookingState.unpaid) SunButton(label: texts.payNow, onPressed: _payNow, isBusy: isBusy),
        OutlinedButton(onPressed: () => context.go('/help/new?booking=${booking.id}'), child: Text(texts.getHelp)),
        if (state == BookingState.booked)
          OutlinedButton(
            onPressed: isBusy ? null : _cancel, style: OutlinedButton.styleFrom(foregroundColor: Brand.error), child: Text(texts.cancelBooking)),
      ]),
    ]);
  }
}
