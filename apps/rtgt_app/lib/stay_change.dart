import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'hotel_view.dart';
import 'theme.dart';
import 'widgets.dart';

typedef LinkedStay = ({String id, bool isBooked});
typedef StayChange = ({bool canChange, LinkedStay? replacedBy, LinkedStay? replaces});

/// What the same hotel has for other dates or guests, and what is booked now.
typedef ChangeRooms = ({DateTime from, DateTime to, Money total, CancellationQuote quote, List<StayOffer> offers, List<RoomFor> rooms});

LinkedStay? _linked(dynamic json) => json is Json ? (id: json['checkoutId'] as String, isBooked: json['isBooked'] as bool) : null;

extension StayChangeApi on Api {
  String _at(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}/stay-change';
  Future<StayChange> stayChange(Booking booking) async {
    final json = await get(_at(booking)) as Json;
    return (canChange: json['canChange'] as bool, replacedBy: _linked(json['replacedBy']), replaces: _linked(json['replaces']));
  }

  Future<ChangeRooms> changeRooms(Booking booking, {required DateTimeRange dates, required int adults, required List<int> childAges, required int rooms}) async {
    final json = await get('${_at(booking)}/rooms?checkIn=${dayOf(dates.start)}&checkOut=${dayOf(dates.end)}&adults=$adults&rooms=$rooms&childAges=${childAges.join(',')}') as Json;
    final now = json['now'] as Json;
    return (
      from: DateTime.parse(now['checkIn'] as String), to: DateTime.parse(now['checkOut'] as String), total: Money(now['currency'] as String, (now['total'] as num).toDouble()),
      quote: CancellationQuote.fromJson(now['cancellation'] as Json), offers: [for (final offer in json['offers'] as List) StayOffer.fromJson(offer as Json)],
      rooms: [for (final room in (json['occupancies'] as List).cast<Json>()) (adults: room['adults'] as int, children: (room['childAges'] as List).length)],
    );
  }
}

/// The way to other dates or guests, and to the other stay when there are two. Takes no room while there is neither.
class StayChangeView extends StatefulWidget {
  const StayChangeView(this.booking, {super.key});

  final Booking booking;

  @override
  State<StayChangeView> createState() => _StayChangeViewState();
}

class _StayChangeViewState extends State<StayChangeView> {
  StayChange? _change;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(StayChangeView old) {
    super.didUpdateWidget(old);
    if (old.booking.id != widget.booking.id || old.booking.state != widget.booking.state) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without this, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final change = await context.session.api.stayChange(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _change = change);
    } on ApiFailure {
      return;
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final (:canChange, :replacedBy, :replaces) = _change ?? (canChange: false, replacedBy: null, replaces: null);
    final isBooked = widget.booking.state == BookingState.booked;
    final other = replacedBy ?? (replaces != null && replaces.isBooked ? replaces : null);
    if (other == null && !(canChange && isBooked)) return const SizedBox();
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            if (other != null) ...[
              if (isBooked && other.isBooked) Heading(texts.bothStaysBooked, style: context.type.titleLarge),
              OutlinedButton(onPressed: () => context.go('/bookings/${other.id}'), child: Text(replacedBy == null ? texts.earlierStay : texts.newStay)),
            ],
            if (canChange && isBooked)
              OutlinedButton.icon(
                onPressed: () => context.go('/bookings/${widget.booking.id}/change'), icon: const Icon(Icons.edit_calendar_outlined, size: 20), label: Text(texts.changeStay)),
          ]),
        ),
      ),
    );
  }
}

/// Finds a room in the same hotel for other dates or guests. The stay that is booked stays booked.
class StayChangePage extends StatelessWidget {
  const StayChangePage(this.id, {super.key});

  final String id;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        BackLink(context.texts.back, () => context.go('/bookings/$id')), const SizedBox(height: 12),
        Loaded(load: () => context.session.api.booking(id), builder: (context, booking, _) => _Change(booking)),
      ]);
}

class _Change extends StatefulWidget {
  const _Change(this.booking);

  final Booking booking;

  @override
  State<_Change> createState() => _ChangeState();
}

class _ChangeState extends State<_Change> with Sending {
  DateTimeRange? _dates;
  late int _adults = widget.booking.guests.isEmpty ? 1 : widget.booking.guests.length;
  late int _rooms = widget.booking.guests.fold<int>(1, (most, guest) => (guest.room ?? 1) > most ? guest.room! : most);
  final _ages = <int>[];
  ChangeRooms? _found;

  /// Rooms are only for what was asked, so another date or guest takes them away, also those that are still on their way.
  var _edits = 0;
  void _edit(VoidCallback change) => setState(() {
        change();
        _found = null;
        _edits++;
      });

  Future<void> _search() {
    final edits = _edits;
    setState(() => _found = null);
    return send(() async {
      final found = await context.session.api.changeRooms(widget.booking, dates: _dates!, adults: _adults, childAges: [..._ages], rooms: _rooms);
      if (mounted && edits == _edits) setState(() => _found = found);
    });
  }

  void _choose(StayOffer offer) => context.push('/trips/${widget.booking.tripId}/checkout',
      extra: Choice(
        offerId: offer.id, product: Product.stay, title: offer.name, price: offer.price, rooms: _found!.rooms, replaces: widget.booking.componentId,
        adults: _found!.rooms.fold<int>(0, (sum, room) => sum + room.adults), children: _found!.rooms.fold<int>(0, (sum, room) => sum + room.children)));

  String _moneyBack(CancellationQuote quote) {
    final texts = context.texts;
    if (!quote.canCancel) return texts.errorCannotCancel;
    String money(double amount) => moneyText(context, Money(quote.currency ?? _found!.total.currency, amount));
    return switch (quote.refund) {
      null => texts.refundNotKnown, 0 => texts.refundNone, final amount => quote.isEstimate ? texts.refundEstimate(money(amount)) : texts.refundWouldBe(money(amount)),
    };
  }

  /// Against what is booked now. Only where both are in one currency.
  String? _difference(Money price) {
    final now = _found!.total;
    if (price.currency != now.currency) return null;
    final cents = (price.amount * 100).round() - (now.amount * 100).round();
    final amount = moneyText(context, Money(now.currency, cents.abs() / 100));
    return cents == 0 ? context.texts.samePrice : cents > 0 ? context.texts.dearerBy(amount) : context.texts.cheaperBy(amount);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final today = DateUtils.dateOnly(DateTime.now());
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Heading(texts.changeStay, style: context.isWide ? context.type.displaySmall : null),
      if (widget.booking.title case final title?) Text(ownDirection(context, title), style: context.font(17, color: Brand.muted)),
      const SizedBox(height: 16),
      Panel(
        child: Form(
          key: form,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
            PickField<DateTimeRange>(
              label: texts.stayDates, empty: texts.chooseDates, value: _dates, error: texts.errorDates, onPicked: (dates) => _edit(() => _dates = dates),
              show: (dates) => '${shortDate(context, dates.start, withWeekday: true)} – ${shortDate(context, dates.end, withWeekday: true)}',
              pick: () => showDateRangePicker(context: context, firstDate: today, lastDate: today.add(const Duration(days: 330)), initialDateRange: _dates)),
            FieldRow.short([
              CountField(label: texts.adults, value: _adults, least: 1, most: 8, onChanged: (value) => _edit(() => _adults = value)),
              CountField(label: texts.children, value: _ages.length, most: 6, onChanged: (value) => _edit(() => value > _ages.length ? _ages.add(8) : _ages.removeLast())),
              CountField(label: texts.rooms, value: _rooms, least: 1, most: 4, onChanged: (value) => _edit(() => _rooms = value)),
            ]),
            if (_ages.isNotEmpty)
              FieldRow.short([
                for (final (index, age) in _ages.indexed)
                  ChoiceField<int>(
                    label: texts.childAge('${index + 1}'), value: age, options: {for (var years = 0; years < 18; years++) years: '$years'},
                    onChanged: (value) => _edit(() => _ages[index] = value)),
              ]),
            ErrorNote(error),
            SunButton(label: texts.search, icon: Icons.search, onPressed: _search, isBusy: isBusy),
          ]),
        ),
      ),
      if (_found case final found? when !isBusy) ...[
        const SizedBox(height: 20),
        Panel(
          child: SizedBox(
            width: double.infinity,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
              Heading(texts.bookedNow, style: context.type.titleLarge),
              FactGrid(minimumWidth: 220, [
                Fact(texts.stayDates, [tripDates(context, found.from, found.to)]), Fact(texts.total, [moneyText(context, found.total)]), Fact(texts.cancelBooking, [_moneyBack(found.quote)]),
              ]),
              Text(texts.keepsStay),
            ]),
          ),
        ),
        const SizedBox(height: 20),
        if (found.offers.isEmpty) Heading(texts.noRooms, style: context.type.titleLarge),
        for (final offer in found.offers)
          Padding(
            padding: const EdgeInsets.only(bottom: 16),
            child: Panel(
              child: Column(key: ValueKey(offer.id), crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
                Heading(asWritten(context, offer.room), style: context.type.titleLarge),
                if (boardText(context, offer) case final board?) Text(board),
                StayTags(offer, withTime: true),
                if (_difference(offer.price) case final difference?) Text(difference, style: context.font(16, weight: 650)),
                PriceRow(offer.price, name: '${offer.room}, ${moneyText(context, offer.price)}', action: texts.choose, onChoose: () => _choose(offer), usual: offer.usualPrice, promotions: offer.promotions),
              ]),
            ),
          ),
      ],
    ]);
  }
}
