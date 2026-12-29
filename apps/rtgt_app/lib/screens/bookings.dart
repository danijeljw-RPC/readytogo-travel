import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../booking.dart';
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

/// What was booked, one detail to a line.
class BookingDetails extends StatelessWidget {
  const BookingDetails(this.booking, {super.key, this.isShort = false});

  final Booking booking;

  /// Keeps each detail to a single line, for a list.
  final bool isShort;

  @override
  Widget build(BuildContext context) {
    final title = booking.title;
    if (title == null) return Text(booking.detail, maxLines: isShort ? 3 : null, overflow: isShort ? TextOverflow.ellipsis : null);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: isShort ? 4 : 14, children: [
      Text(ownDirection(context, title), style: isShort ? context.type.titleMedium : context.type.titleLarge),
      for (final (label, values) in booking.lines)
        if (isShort)
          Text.rich(TextSpan(children: [
            TextSpan(text: '$label  ', style: context.font(16, color: Brand.muted)),
            TextSpan(text: [for (final value in values) ownDirection(context, value)].join(' · '), style: context.font(16, weight: 600)),
          ]))
        else Fact(label, values),
    ]);
  }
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

/// One booking in a trip's list.
class BookingCard extends StatelessWidget {
  const BookingCard(this.booking, {super.key});

  final Booking booking;

  @override
  Widget build(BuildContext context) => Panel(
        onTap: () => context.go('/bookings/${booking.id}'),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(booking.isFlight ? Icons.flight : Icons.hotel_outlined, size: 26), const SizedBox(width: 14),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              BookingDetails(booking, isShort: true), const SizedBox(height: 12),
              SizedBox(
                width: double.infinity,
                child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 4, children: [
                  _State(booking.state), Text(moneyText(context, booking.total), style: context.type.titleMedium),
                ]),
              ),
            ]),
          ),
        ]),
      );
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

  @override
  void initState() {
    super.initState();
    _watch();
  }

  @override
  void didUpdateWidget(_BookingView old) {
    super.didUpdateWidget(old);
    _watch();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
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
    Widget fact(String label, String value) => Padding(padding: const EdgeInsets.only(top: 14), child: Fact(label, [value]));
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
            fact(texts.travellers, booking.travellers.join(', ')),
            fact(texts.total, moneyText(context, booking.total)),
            if (refund != null)
              refund.paid != null
                  ? fact(texts.refundPaid, moneyText(context, Money(refund.currency, refund.paid!)))
                  : fact(texts.refundOwed, refund.amount == null ? texts.amountUnknown : moneyText(context, Money(refund.currency, refund.amount!))),
          ]),
        ),
      ),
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
