import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../activities.dart';
import '../api.dart';
import '../booking.dart';
import '../costs.dart';
import '../extras.dart';
import '../flight_view.dart';
import '../hotel_addons.dart';
import '../guest_names.dart';
import '../hotel_view.dart';
import '../memberships.dart';
import '../l10n/app_localizations.dart';
import '../flight_requests.dart';
import '../later_extras.dart';
import '../stay_change.dart';
import '../stay_requests.dart';
import '../service_desk.dart';
import '../theme.dart';
import '../ticket_view.dart';
import '../widgets.dart';
import 'trip_esims.dart';

String stateText(Texts texts, BookingState state) => switch (state) {
      BookingState.booked => texts.statusBooked,
      BookingState.confirming => texts.statusConfirming,
      BookingState.unpaid || BookingState.unfinished => texts.statusUnpaid,
      BookingState.checking => texts.statusChecking,
      BookingState.failed => texts.statusFailed,
      BookingState.cancelling => texts.statusCancelling,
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
    final Booking(:title, :lines, :travellers, :guests) = booking;
    final texts = context.texts;
    final rooms = {for (final guest in guests) ?guest.room}.toList()..sort();
    final people = Fact(texts.travellers, travellers);
    // With several rooms, who sleeps where. The first name is the one that the hotel has.
    final byRoom = rooms.length < 2 ? [people] : [
      for (final room in rooms)
        Fact(texts.roomNumber(room), [
          for (final guest in guests) if (guest.room == room && guest.isLead) '${guest.name} · ${texts.leadGuest}',
          for (final guest in guests) if (guest.room == room && !guest.isLead) guest.name,
        ]),
    ];
    if (booking.flight case final flight?) {
      return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
        FlightView(flight),
        if (flight.fare == null) FactGrid(minimumWidth: 220, [for (final line in lines) if (line.kind == 'terms') Fact(line.label, line.values)]),
        const Divider(), people,
        if (booking.extras case final extras when extras.isNotEmpty)
          FactGrid(minimumWidth: 220, [
            for (final MapEntry(key: id, value: name) in booking.names.entries)
              if (extras.any((extra) => extra.travellerId == id)) Fact('${texts.extras} · $name', [for (final extra in extras) if (extra.travellerId == id) extra.textFor(context, isBooked: booking.state == BookingState.booked)]),
          ]),
      ]);
    }
    if (title == null) return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [Text(booking.detail), people]);
    Widget group(String kind) => FactGrid(minimumWidth: booking.isStay ? 120 : 220, [
          for (final line in lines) if (line.kind == kind && !line.isLong) Fact(line.label, line.values),
          if (kind == 'time') ...byRoom,
        ]);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
      Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(ownDirection(context, title), style: context.type.titleLarge),
        for (final line in lines) if (line.kind == 'room') Text(ownDirection(context, line.values.join(', ')), style: context.font(17)),
      ]),
      group('time'), group('terms'),
      for (final line in lines) if (line.isLong) Folded(line.label, [for (final note in line.values) Text(ownDirection(context, note))]),
    ]);
  }
}

/// A label and an amount at either end of a line.
class AmountRow extends StatelessWidget {
  const AmountRow(this.label, this.amount, {super.key, this.detail, this.isMain = false, this.isLive = false});

  final String label;
  final String amount;

  /// Below the label.
  final String? detail;
  final bool isMain;

  /// Read out whenever it changes.
  final bool isLive;

  @override
  Widget build(BuildContext context) => MergeSemantics(
        child: Semantics(
          liveRegion: isLive,
          child: SizedBox(
            width: double.infinity,
            child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, children: [
              if (detail case final detail?)
                Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(label, style: context.type.titleMedium), Text(detail, style: context.font(16, color: Brand.muted)),
                ])
              else
                Text(label, style: context.type.titleMedium),
              Text(amount, style: isMain ? context.type.headlineSmall : context.type.titleMedium),
            ]),
          ),
        ),
      );
}

/// What a booking comes to. With a coupon or points, also the price and what they take off.
class BookingAmounts extends StatelessWidget {
  const BookingAmounts(this.booking, {super.key, required this.totalLabel, this.isLive = false, this.focus});

  final Booking booking;
  final String totalLabel;

  /// Whether the total can change while it is shown. The number of points is beside the way to change it then.
  final bool isLive;

  /// Of the total.
  final FocusNode? focus;

  static String _name(BuildContext context, BookedExtra item) => const {'esim', 'ride'}.contains(item.category) ? addOnName(context, item.category) : item.text;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final costs = booking.costs;
    final total = AmountRow(totalLabel, moneyText(context, booking.total), isMain: true, isLive: isLive);
    final isListed = booking.discount != null || (costs?.extras.isNotEmpty ?? false);
    return Column(spacing: 4, children: [
        if (costs case Costs(:final base?, :final taxes?, :final fees?)) ...[
          AmountRow(texts.basePrice, moneyText(context, base)), AmountRow(texts.taxes, moneyText(context, taxes)), if (fees.amount > 0) AmountRow(texts.fees, moneyText(context, fees)),
        ] else if (isListed)
          AmountRow(texts.price, moneyText(context, costs?.price ?? booking.price)),
        for (final (:item, :amount) in costs?.extras ?? const <CostItem>[]) AmountRow(_name(context, item), moneyText(context, amount)),
        if (booking.discount case final discount?)
          AmountRow(
            booking.points == null ? texts.discount : texts.pointsUsed, asWritten(context, '−${moneyText(context, discount)}'),
            detail: switch (booking.points) { final points? when !isLive => pointsText(context, points), _ => null }),
        if (focus case final focus?) Landing(focus, child: total) else total,
        if (booking.atProperty case final arrival?) ...[
          AmountRow(texts.paidAtProperty, moneyText(context, arrival)),
          AmountRow(texts.stayTotal, moneyText(context, Money(arrival.currency, ((booking.total.amount + arrival.amount) * 100).round() / 100))),
        ],
        if (costs != null && !isLive) ...[
          for (final (:item, :amount) in costs.later) AmountRow(_name(context, item), moneyText(context, amount), detail: texts.boughtLater),
          for (final paid in costs.paid) AmountRow(texts.paidAmount, moneyText(context, paid)),
          if (costs.dueNow case final due? when due.amount > 0) AmountRow(texts.dueNow, moneyText(context, due)),
        ],
    ]);
  }
}

/// What happens to the money for a booking that did not go ahead. Null when there is nothing to say.
Widget? _moneyBack(BuildContext context, Booking booking) {
  final texts = context.texts;
  final refund = booking.refund;
  if (booking.agreedRefund case (:final amount, :final currency, :final isEstimate, points: _)) {
    return AmountRow(isEstimate ? texts.refundEstimated : texts.refundAgreed, amount == null ? texts.amountUnknown : moneyText(context, Money(currency, amount)));
  }
  if (booking.costs case Costs(:final refunded, :final refundOwed, :final isRefundUnknown) when refunded.isNotEmpty || refundOwed.isNotEmpty || isRefundUnknown) {
    return Column(spacing: 4, children: [
      for (final amount in refunded) AmountRow(texts.refundPaid, moneyText(context, amount)),
      for (final amount in refundOwed) AmountRow(texts.refundOwed, moneyText(context, amount)),
      if (isRefundUnknown) AmountRow(texts.refundOwed, texts.amountUnknown),
    ]);
  }
  if (refund == null) return booking.state == BookingState.failed ? Text(texts.notCharged) : null;
  final Refund(:paid, :amount, :currency) = refund;
  return paid != null
      ? AmountRow(texts.refundPaid, moneyText(context, Money(currency, paid)))
      : AmountRow(texts.refundOwed, amount == null ? texts.amountUnknown : moneyText(context, Money(currency, amount)));
}

/// What comes back of the points of a booking. Null when there is nothing to say.
Widget? _pointsBack(BuildContext context, Booking booking) {
  final texts = context.texts;
  final isUnknown = switch (booking.refund) { final refund? => refund.amount == null && refund.paid == null, _ => false };
  // Until payment opens they are those of an earlier try.
  if (booking.state == BookingState.unfinished) return null;
  if (booking.agreedRefund case (:final isEstimate, :final points, amount: _, currency: _) when booking.points != null) {
    return Text(switch (points) {
      null => texts.pointsBackUnknown,
      final points => isEstimate ? texts.pointsBackAbout(pointsText(context, points)) : texts.pointsBack(pointsText(context, points)),
    });
  }
  return switch (booking.paidPoints) {
    (returned: _, isReturning: true) => AmountRow(texts.pointsReturned, texts.pointsOnTheirWay),
    (:final returned, isReturning: _) when returned > 0 => AmountRow(texts.pointsReturned, pointsText(context, returned)),
    // They follow the money.
    _ when booking.points != null && booking.state == BookingState.cancelled && isUnknown => AmountRow(texts.pointsReturned, texts.pointsToBeConfirmed),
    _ => null,
  };
}

/// What a trip costs so far, and what is still to be paid.
class TripTotal extends StatelessWidget {
  const TripTotal(this.bookings, {super.key});

  final Iterable<Booking> bookings;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final standing = bookings.where((booking) => const {BookingState.booked, BookingState.cancelling, BookingState.confirming, BookingState.checking}.contains(booking.state));
    final booked = totalOf(standing);
    final atProperty = sumOf([for (final booking in standing) ?booking.atProperty]);
    final refunded = sumOf([for (final booking in standing) ...?booking.costs?.refunded]);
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
        if (refunded.isNotEmpty) row(texts.refundPaid, refunded, context.type.titleMedium),
        if (atProperty.isNotEmpty) row(texts.paidAtProperty, atProperty, context.type.titleMedium),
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
    final room = {for (final line in lines) if (line.kind == 'room') line.values.first}.join(', ');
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
          flight != null ? AirlineLogo(flight.carrierCode) : PictureBox.icon(switch (booking.product) { Product.flight => Icons.flight_takeoff, Product.activity => Icons.local_activity_outlined, Product.stay => Icons.hotel_outlined }),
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
        ?_moneyBack(context, booking), ?_pointsBack(context, booking),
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

class _BookingViewState extends State<_BookingView> with Sending, FollowsLanguage {
  Timer? _timer;
  int _checks = 0;
  Hotel? _hotel;
  bool _isHotelAsked = false;
  Arrival? _arrival;
  int _arrivalReadings = 0;

  /// Count the questions, because an earlier answer may be in another language.
  int _hotelReadings = 0;
  int _restReadings = 0;
  Trip? _trip;
  List<Booking> _others = const [];

  @override
  void initState() {
    super.initState();
    _watch();
    WidgetsBinding.instance.addPostFrameCallback((_) { unawaited(_findRest()); unawaited(_findArrival()); });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    unawaited(_findHotel());
  }

  /// The booking itself is read again by the page.
  @override
  void readAgain() {
    _isHotelAsked = false;
    unawaited(_findRest());
  }

  @override
  void didUpdateWidget(_BookingView old) {
    super.didUpdateWidget(old);
    _watch();
    unawaited(_findHotel());
    if (old.booking.state != widget.booking.state) {
      unawaited(_findRest());
      WidgetsBinding.instance.addPostFrameCallback((_) => _findArrival());
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  /// The booking stands without these details, so a failure is not shown.
  Future<void> _findHotel() async {
    if (_isHotelAsked || !widget.booking.isStay || !const {BookingState.booked, BookingState.cancelling}.contains(widget.booking.state)) return;
    _isHotelAsked = true;
    final reading = ++_hotelReadings;
    try {
      final hotel = await context.session.api.bookedHotel(widget.booking);
      if (mounted && reading == _hotelReadings) setState(() => _hotel = hotel);
    } on ApiFailure {
      if (reading == _hotelReadings) _isHotelAsked = false;
    }
  }

  /// What the hotel has sent since. A cancelled stay has none of it any more.
  Future<void> _findArrival() async {
    if (!mounted || !widget.booking.isStay) return;
    // Whatever was asked for before may be about a booking that no longer stands.
    final reading = ++_arrivalReadings;
    if (!const {BookingState.booked, BookingState.cancelling}.contains(widget.booking.state)) return setState(() => _arrival = null);
    try {
      final arrival = await context.session.api.arrival(widget.booking);
      if (mounted && reading == _arrivalReadings) setState(() => _arrival = arrival);
    } on ApiFailure {
      return;
    }
  }

  /// The trip this belongs to, and what else is booked for it. The booking stands without them, so a failure is not shown.
  Future<void> _findRest() async {
    if (!mounted) return;
    final reading = ++_restReadings;
    final api = context.session.api;
    final Booking(:id, :tripId) = widget.booking;
    try {
      final trip = await api.trip(tripId);
      final all = await api.bookings(tripId);
      if (mounted && reading == _restReadings) setState(() { _trip = trip; _others = [for (final booking in all) if (booking.id != id) booking]; });
    } on ApiFailure {
      return;
    }
  }

  bool _isStanding(Product product) => [widget.booking, ..._others].any((booking) => booking.product == product && booking.state.isStanding);

  /// Whether a later try at the same thing stands. A trip can have any number of activities.
  bool _isMadeGood(Booking tried) =>
      tried.isActivity ? [widget.booking, ..._others].any((booking) => booking.isActivity && booking.title == tried.title && booking.state.isStanding) : _isStanding(tried.product);

  bool get _isOver => _trip?.end?.isBefore(DateUtils.dateOnly(DateTime.now())) ?? false;

  /// What to look for next: the other half of the trip, or another try at this one. Null when there is nothing left to book.
  Product? get _nextSearch {
    final trip = _trip;
    if (trip == null || trip.isArchived || _isOver) return null;
    final Booking(:product, :state) = widget.booking;
    final wanted = switch ((state, product)) {
      (BookingState.booked, Product.stay) => Product.flight, (BookingState.booked, Product.flight) => Product.stay, (BookingState.failed, _) => product, _ => null,
    };
    final session = context.session;
    final isSold = switch (wanted) {
      null => false, Product.stay => session.hotelsEnabled, Product.flight => session.flightsEnabled, Product.activity => session.activitiesEnabled,
    };
    return !isSold || (wanted == product ? _isMadeGood(widget.booking) : _isStanding(wanted!)) ? null : wanted;
  }

  /// Leaves out tries that came to nothing, once a later one stands.
  Iterable<Booking> get _restOfTrip => _others.where((booking) =>
      booking.state.isStanding || (const {BookingState.failed, BookingState.cancelled}.contains(booking.state) && !_isMadeGood(booking)));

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
        final _BookingView(booking: Booking(:id), :reload) = widget;
        Future<bool> isUnpaid() async => (await session.api.booking(id)).state == BookingState.unpaid;
        // The page that was opened is given again even when it has been paid since, so the booking is asked for first.
        if (!await isUnpaid()) return reload();
        try {
          await session.openPage((await session.api.paymentPage(id)).page);
        } on ApiFailure {
          if (await isUnpaid()) rethrow;
          await reload();
        }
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
      final amount when widget.booking.isFlight && quote.isEstimate => texts.refundUpTo(money(amount)),
      final amount => quote.isEstimate ? texts.refundEstimate(money(amount)) : texts.refundWouldBe(money(amount)),
    };
    final points = switch (quote.points) {
      null => texts.pointsBackUnknown,
      final points => quote.isEstimate ? texts.pointsBackAbout(pointsText(context, points)) : texts.pointsBack(pointsText(context, points)),
    };
    final fee = quote.fee ?? 0;
    final agreed = await confirm(context, title: texts.cancelBookingQuestion, keep: texts.keepBooking, action: texts.cancelBooking,
        detail: [
          if (widget.booking.isFlight) texts.cancelsEveryone(widget.booking.names.values.join(', ')),
          if (quote.isAirlineChange) texts.airlineChangedFirst,
          refund, if (widget.booking.points != null) points, if (fee > 0) texts.cancellationFee(money(fee)),
          if (quote.serviceFee case final charge?) texts.serviceFeeMay(moneyText(context, charge)),
        ].join('\n'));
    if (!agreed || !mounted) return;
    late final Booking after;
    if (!await send(() async => after = await api.cancelBooking(widget.booking, quote.refund), checksForm: false)) return;
    if (mounted && after.state != BookingState.cancelled) context.say(texts.cancellationAsked);
    await widget.reload();
  }

  Future<void> _remind(bool isOn) async {
    final api = context.session.api;
    await send(() => api.remindOfDeadline(widget.booking, isOn: isOn), checksForm: false);
    if (mounted && error == null) await widget.reload();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final booking = widget.booking;
    final state = booking.state;
    final next = _nextSearch;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.backToTrip, () => context.go('/trips/${booking.tripId}')), const SizedBox(height: 12),
      Panel(
        color: Brand.skyLight, padding: const EdgeInsets.all(28),
        child: Row(children: [
          Expanded(
            child: Semantics(
              liveRegion: true,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(switch (booking.product) { Product.flight => texts.flight, Product.activity => texts.activity, Product.stay => texts.stay }, style: context.type.titleSmall), const SizedBox(height: 6),
                Heading(stateText(texts, state), style: context.isWide ? context.type.displaySmall : null),
                if (state == BookingState.confirming || state == BookingState.checking) ...[const SizedBox(height: 14), Text(texts.doNotPayAgain)],
                if (state == BookingState.failed && booking.refund == null) ...[const SizedBox(height: 14), Text(texts.notCharged)],
                if (state == BookingState.confirming) ...[const SizedBox(height: 18), const SizedBox(width: 240, child: LinearProgressIndicator())],
              ]),
            ),
          ),
          if (context.isWide) Scene(switch (booking.product) { Product.flight => 'flight', Product.activity => 'trip', Product.stay => 'hotel' }, height: 190),
        ]),
      ),
      const SizedBox(height: 20),
      Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            BookingDetails(booking),
            const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
            BookingAmounts(booking, totalLabel: texts.total),
            if (booking.refund != null || booking.agreedRefund != null || state != BookingState.failed) ?_moneyBack(context, booking),
            ?_pointsBack(context, booking),
            if (booking.deadline case (:final remindAt, :final isOn) when state == BookingState.booked && remindAt.isAfter(DateTime.now()))
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: TickRow(
                  label: texts.remindDeadline, value: isOn,
                  onChanged: (value) {
                    if (!isBusy) unawaited(_remind(value));
                  }),
              ),
          ]),
        ),
      ),
      if (_arrival case final arrival? when arrival.number != null || arrival.notes != null) ...[
        const SizedBox(height: 20), Panel(child: SizedBox(width: double.infinity, child: ArrivalView(arrival))),
      ],
      if (booking.isStay && booking.extras.isNotEmpty && const {BookingState.booked, BookingState.confirming, BookingState.cancelling, BookingState.cancelled}.contains(state))
        BoughtAddOnsView(booking, key: const ValueKey('add-ons')),
      if (booking.isStay) StayChangeView(booking, key: const ValueKey('change')),
      if (booking.isStay && state == BookingState.booked) GuestNamesView(booking, key: const ValueKey('names')),
      if (booking.isStay && const {BookingState.booked, BookingState.confirming}.contains(state)) StayRequestsView(booking, key: const ValueKey('requests')),
      if (booking.isFlight && const {BookingState.booked, BookingState.cancelling}.contains(state)) TicketView(booking, key: const ValueKey('ticket')),
      if (booking.isFlight && const {BookingState.booked, BookingState.cancelling}.contains(state)) ServiceDeskView(booking, key: const ValueKey('desk')),
      if (booking.isFlight && state == BookingState.booked) LaterExtrasView(booking, key: const ValueKey('extras')),
      if (booking.isFlight && state == BookingState.booked) FlightRequestsView(booking, key: const ValueKey('requests')),
      if (booking.isActivity && const {BookingState.booked, BookingState.cancelling, BookingState.cancelled}.contains(state)) ActivityTicketView(booking, key: const ValueKey('activity')),
      if (!booking.isActivity && const {BookingState.booked, BookingState.confirming, BookingState.cancelling, BookingState.cancelled}.contains(state)) BookedMembershipsView(booking, key: const ValueKey('memberships')),
      if (_hotel case final hotel? when !hotel.isEmpty) ...[
        const SizedBox(height: 20), Panel(child: SizedBox(width: double.infinity, child: HotelView(hotel))),
      ],
      if (_restOfTrip.isNotEmpty) ...[
        const SizedBox(height: 28), Heading(texts.restOfTrip, style: context.type.headlineSmall), const SizedBox(height: 14),
        for (final other in _restOfTrip) Padding(padding: const EdgeInsets.only(bottom: 12), child: BookingCard(other)),
      ],
      const SizedBox(height: 24), ErrorNote(error),
      Wrap(spacing: 12, runSpacing: 12, children: [
        if (next != null)
          SunButton(
            label: switch (next) { Product.flight => texts.findFlight, Product.activity => texts.findActivity, Product.stay => texts.findStay },
            icon: switch (next) { Product.flight => Icons.flight, Product.activity => Icons.local_activity_outlined, Product.stay => Icons.hotel_outlined },
            onPressed: () => context.go('/trips/${booking.tripId}/${switch (next) {
              Product.flight => 'flights${!booking.isFlight || _isStanding(Product.stay) ? '?$bothParameter' : ''}', Product.activity => 'activities', Product.stay => 'stays',
            }}')),
        if (state == BookingState.unpaid) SunButton(label: texts.payNow, onPressed: _payNow, isBusy: isBusy),
        if (state == BookingState.booked && context.session.esimsEnabled && _trip != null && !_trip!.isArchived && !_isOver)
          OutlinedButton(onPressed: () => context.go(tripEsimsPath(booking.tripId)), child: Text(texts.findEsims)),
        if (_arrival?.hasReceipt ?? false)
          OutlinedButton.icon(
            onPressed: () => context.session.openLink(context.session.api.receiptAddress(booking)), icon: const Icon(Icons.download), label: Text(texts.receipt)),
        OutlinedButton(onPressed: () => context.go('/help/new?booking=${booking.id}'), child: Text(texts.getHelp)),
        if (state == BookingState.booked)
          OutlinedButton(
            onPressed: isBusy ? null : _cancel, style: OutlinedButton.styleFrom(foregroundColor: Brand.error), child: Text(texts.cancelBooking)),
      ]),
    ]);
  }
}
