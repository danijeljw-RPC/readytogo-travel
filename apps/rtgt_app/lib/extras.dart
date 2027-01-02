import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'fields.dart';
import 'flight_view.dart';
import 'l10n/app_localizations.dart';
import 'screens/bookings.dart';
import 'seat_map.dart';
import 'theme.dart';
import 'widgets.dart';

typedef ChosenExtra = ({String travellerId, String extraId, int quantity});

/// Something for one traveller on one flight that is part of a booking.
class BookedExtra {
  BookedExtra.fromJson(Json json)
      : travellerId = json['travellerId'] as String? ?? '', category = json['category'] as String? ?? '', name = json['name'] as String, seat = json['seat'] as String?, quantity = json['quantity'] as int,
        origin = json['origin'] as String?, destination = json['destination'] as String?, status = json['status'] as String?,
        refund = json['refund'] == null ? null : (
          owed: ((json['refund'] as Json)['amount'] as num?)?.toDouble(), paid: ((json['refund'] as Json)['paidAmount'] as num?)?.toDouble(), currency: (json['refund'] as Json)['currency'] as String);

  final String travellerId;

  /// Such as seat or bag, and esim or ride with a stay.
  final String category;

  /// As the airline calls it.
  final String name;

  /// Such as 12A. Null for a bag.
  final String? seat;
  final int quantity;
  final String? origin;
  final String? destination;

  /// Waiting, Confirmed or Failed, apart from the flight. Null until the booking was sent to the airline.
  final String? status;

  /// For one that the airline did not add.
  final ({double? owed, double? paid, String currency})? refund;

  /// With what became of it, unless it is simply there.
  String textFor(BuildContext context, {required bool isBooked}) {
    final texts = context.texts;
    return [
      text, if (status == 'Waiting' && isBooked) texts.statusConfirming, if (status == 'Failed') texts.notAdded,
      if (refund case (:final owed, :final paid, :final currency))
        if (paid ?? owed case final amount?) ...[if (amount > 0) '${paid == null ? texts.refundOwed : texts.refundPaid}: ${moneyText(context, Money(currency, amount))}'] else texts.refundNotKnown,
    ].join(' · ');
  }

  String get text => [seat ?? (quantity > 1 ? '$quantity × $name' : name), if (origin != null && destination != null) '$origin – $destination'].join(' · ');
}

class ExtraBag {
  ExtraBag.fromJson(Json json) : type = json['type'] as String, pieces = json['pieces'] as int, weight = (json['weightKg'] as num?)?.toDouble(), most = json['most'] as int?;

  final String type;
  final int pieces;

  /// In kilograms. Null when the airline does not say.
  final double? weight;

  /// For one traveller on one flight, over all bags of this type. Null when the airline does not say.
  final int? most;
}

class ExtraSeat {
  ExtraSeat.fromJson(Json json)
      : number = json['number'] as String, row = json['row'] as int, column = json['column'] as String, type = json['type'] as String, position = json['position'] as String?;

  final String number;
  final int row;
  final String column;
  final String type;

  /// Null when the airline does not say.
  final String? position;
}

class OfferedExtra {
  OfferedExtra.fromJson(Json json)
      : id = json['id'] as String, category = json['category'] as String, name = json['name'] as String, amount = (json['amount'] as num?)?.toDouble(),
        isAvailable = json['isAvailable'] as bool, most = json['most'] as int, passengerTypes = (json['passengerTypes'] as List).cast(),
        isAdultsOnly = json['isAdultsOnly'] as bool, segment = json['segment'] as int,
        seat = json['seat'] == null ? null : ExtraSeat.fromJson(json['seat'] as Json), bag = json['bag'] == null ? null : ExtraBag.fromJson(json['bag'] as Json);

  final String id;
  final String category;
  final String name;

  /// For one. Null when it can only be asked for.
  final double? amount;
  final bool isAvailable;
  final int most;
  final List<String> passengerTypes;
  final bool isAdultsOnly;
  final int segment;
  final ExtraSeat? seat;
  final ExtraBag? bag;

  bool get isSold => amount != null && isAvailable;
}

typedef ExtraSegment = ({String origin, String destination, String number, DateTime departure});
typedef ExtraTraveller = ({String id, String type, bool isMinor, Set<(int segment, String category)> taken});

/// What can be added to the flight that is held.
class OfferedExtras {
  OfferedExtras.fromJson(Json json)
      : isOpen = json['isOpen'] as bool, currency = json['currency'] as String,
        chosen = [
          for (final extra in json['chosen'] as List? ?? const [])
            (travellerId: (extra as Json)['travellerId'] as String, extraId: extra['extraId'] as String, quantity: extra['quantity'] as int),
        ],
        travellers = [
          for (final traveller in json['travellers'] as List)
            (id: (traveller as Json)['travellerId'] as String, type: traveller['type'] as String, isMinor: traveller['isMinor'] as bool, taken: {
              for (final own in json['taken'] as List? ?? const [])
                if ((own as Json)['travellerId'] == traveller['travellerId']) (own['segment'] as int, own['category'] as String),
            }),
        ],
        segments = [
          for (final segment in json['segments'] as List)
            (
              origin: (segment as Json)['origin'] as String, destination: segment['destination'] as String, number: segment['number'] as String,
              departure: DateTime.parse(segment['departure'] as String),
            ),
        ],
        extras = [for (final extra in json['extras'] as List) OfferedExtra.fromJson(extra as Json)];

  final bool isOpen;
  final String currency;
  final List<ChosenExtra> chosen;
  final List<ExtraTraveller> travellers;
  final List<ExtraSegment> segments;
  final List<OfferedExtra> extras;

  /// Whether there is anything to choose.
  bool get hasChoice => isOpen && extras.any((extra) => extra.isSold && travellers.any((traveller) => suits(extra, traveller)));
  static bool suits(OfferedExtra extra, ExtraTraveller traveller) => !traveller.taken.contains((extra.segment, extra.category)) && extra.passengerTypes.contains(traveller.type) && !(extra.isAdultsOnly && traveller.isMinor);
}

extension ExtrasApi on Api {
  Future<OfferedExtras> offeredExtras(String bookingId) async => OfferedExtras.fromJson(await get('v1/checkouts/$bookingId/extras') as Json);

  /// Replaces everything that was added. The new total has to be accepted.
  Future<Booking> changeExtras(Booking booking, List<ChosenExtra> chosen) async => Booking.fromJson(await putOnce('v1/checkouts/${booking.id}/extras', {
        'revisionNumber': booking.number,
        'extras': [for (final (:travellerId, :extraId, :quantity) in chosen) {'travellerId': travellerId, 'extraId': extraId, 'quantity': quantity}],
      }) as Json);
}

String _nameOf(Texts texts, String category) => switch (category) {
      'seat' => texts.seats, 'bag' => texts.extraBags, 'meal' => texts.meals, 'lounge' => texts.airportLounge, 'pet' => texts.travellingWithPets,
      'assistance' => texts.specialAssistance, _ => texts.otherServices,
    };

/// Chooses what to add, for each traveller on each flight. Everything can be skipped.
class ExtrasStep extends StatefulWidget {
  const ExtrasStep({super.key, required this.offered, required this.names, required this.included, required this.isBusy, required this.error, required this.onDone, required this.onBack, this.isBooked = false});

  final OfferedExtras offered;

  /// The flight is booked, so these are paid for by themselves.
  final bool isBooked;

  /// Of the travellers, by their IDs.
  final Map<String, String> names;

  /// What the fare has already. Null when that is not known.
  final List<Bag>? included;
  final bool isBusy;
  final String? error;

  /// With whether it is what the booking has already.
  final void Function(List<ChosenExtra> chosen, bool isSame) onDone;
  final VoidCallback onBack;

  @override
  State<ExtrasStep> createState() => _ExtrasStepState();
}

class _ExtrasStepState extends State<ExtrasStep> {
  final _chosen = <({String travellerId, String extraId}), int>{};

  /// By flight.
  var _seatsOf = <int, List<OfferedExtra>>{};

  @override
  void initState() {
    super.initState();
    _fill();
    // At checkout it takes the place of a longer step, and would otherwise open wherever that one was scrolled to.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(Scrollable.ensureVisible(context, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart));
    });
  }

  @override
  void didUpdateWidget(ExtrasStep old) {
    super.didUpdateWidget(old);
    if (!identical(old.offered, widget.offered)) _fill();
  }

  /// What is on the booking, as far as it is still offered.
  void _fill() {
    _seatsOf = {};
    for (final extra in widget.offered.extras) {
      if (extra.seat != null) (_seatsOf[extra.segment] ??= []).add(extra);
    }
    final sold = {for (final extra in widget.offered.extras) if (extra.isSold) extra.id};
    _chosen..clear()..addAll({
      for (final (:travellerId, :extraId, :quantity) in widget.offered.chosen) if (sold.contains(extraId)) (travellerId: travellerId, extraId: extraId): quantity,
    });
  }

  List<ChosenExtra> get _all => [for (final MapEntry(:key, :value) in _chosen.entries) (travellerId: key.travellerId, extraId: key.extraId, quantity: value)];
  bool get _isSame => _all.length == widget.offered.chosen.length && _all.toSet().containsAll(widget.offered.chosen);
  double get _sum => _chosen.entries.fold(0, (sum, entry) => sum + widget.offered.extras.firstWhere((extra) => extra.id == entry.key.extraId).amount! * entry.value);

  void _set(ExtraTraveller traveller, OfferedExtra extra, int quantity) => setState(() {
        final key = (travellerId: traveller.id, extraId: extra.id);
        quantity == 0 ? _chosen.remove(key) : _chosen[key] = quantity;
      });

  Widget _seats(int segment, List<OfferedExtra> seats) {
    final travellers = [for (final traveller in widget.offered.travellers) if (seats.any((seat) => OfferedExtras.suits(seat, traveller))) traveller];
    if (travellers.isEmpty) return const SizedBox();
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: SeatChooser(
        seats: seats, travellers: travellers, names: widget.names, currency: widget.offered.currency,
        chosen: {for (final key in _chosen.keys) for (final seat in seats) if (seat.id == key.extraId) key.travellerId: seat},
        onChanged: (traveller, seat) => setState(() {
          _chosen.removeWhere((key, _) => key.travellerId == traveller.id && seats.any((other) => other.id == key.extraId));
          if (seat != null) _chosen[(travellerId: traveller.id, extraId: seat.id)] = 1;
        })),
    );
  }

  Widget _segmentTitle(ExtraSegment segment) => Padding(
        padding: const EdgeInsets.only(top: 18),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Heading('${segment.origin} – ${segment.destination}', style: context.type.titleLarge),
          Text('${segment.number} · ${dateText(context, segment.departure)}', style: context.font(16, color: Brand.muted)),
        ]),
      );

  /// How many more of this bag this traveller may take.
  int _mostOf(ExtraTraveller traveller, OfferedExtra extra) {
    final bag = extra.bag!;
    if (bag.most == null) return extra.most;
    final others = widget.offered.extras.where((other) => other.id != extra.id && other.segment == extra.segment && other.bag?.type == bag.type)
        .fold(0, (sum, other) => sum + (_chosen[(travellerId: traveller.id, extraId: other.id)] ?? 0) * other.bag!.pieces);
    return ((bag.most! - others) ~/ bag.pieces).clamp(0, extra.most);
  }

  Widget _bag(ExtraTraveller traveller, OfferedExtra extra) {
    final label = '${ownDirection(context, extra.name)} · ${moneyText(context, Money(widget.offered.currency, extra.amount!))}';
    final count = _chosen[(travellerId: traveller.id, extraId: extra.id)] ?? 0;
    final most = _mostOf(traveller, extra);
    final key = ValueKey((traveller.id, extra.id));
    final bag = extra.bag!;
    final limit = bag.most ?? extra.most * bag.pieces;
    final detail = [
      bagText(context, Bag(switch (bag.type) { 'Checked' => BagKind.checked, 'Cabin' => BagKind.cabin, _ => BagKind.other }, bag.pieces, bag.weight)),
      if (limit > 1) context.texts.mostBags(limit),
    ].join(' · ');
    return extra.most == 1
        ? TickRow(key: key, label: label, detail: detail, value: count > 0, isEnabled: count > 0 || most > 0, onChanged: (value) => _set(traveller, extra, value ? 1 : 0))
        : Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              CountField(key: key, label: label, value: count, most: most, onChanged: (value) => _set(traveller, extra, value)),
              Text(detail, style: context.font(16, color: Brand.muted)),
            ]));
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final OfferedExtras(:segments, :travellers, :extras, :currency) = widget.offered;
    final onRequest = {for (final extra in extras) if (extra.amount == null) _nameOf(texts, extra.category)};
    final seats = extras.where((extra) => extra.seat != null);
    final bags = extras.where((extra) => extra.bag != null && extra.isSold);
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 760),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Panel(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            if (seats.any((seat) => seat.isSold)) ...[
              Heading(texts.seats, style: context.type.headlineSmall),
              for (final (index, segment) in segments.indexed)
                if (_seatsOf[index] case final onThis? when onThis.any((seat) => seat.isSold)) ...[_segmentTitle(segment), _seats(index, onThis)],
              if (bags.isNotEmpty) const Padding(padding: EdgeInsets.symmetric(vertical: 20), child: Divider()),
            ],
            if (bags.isNotEmpty) ...[
              if (widget.included case final included?) ...[
                Fact(texts.includedBags, [if (included.isEmpty) texts.noBags, for (final bag in included) bagText(context, bag)]), const SizedBox(height: 18),
              ],
              Heading(texts.extraBags, style: context.type.headlineSmall),
            ],
            for (final (index, segment) in segments.indexed) if (bags.any((bag) => bag.segment == index)) ...[
              _segmentTitle(segment),
              for (final traveller in travellers) if (bags.any((bag) => bag.segment == index && OfferedExtras.suits(bag, traveller))) ...[
                const SizedBox(height: 12), Text(widget.names[traveller.id] ?? '', style: context.type.titleMedium),
                for (final bag in bags) if (bag.segment == index && OfferedExtras.suits(bag, traveller)) _bag(traveller, bag),
              ],
            ],
            if (onRequest.isNotEmpty) ...[const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()), Fact(texts.onRequest, [...onRequest])],
            if (_sum > 0) ...[
              const Padding(padding: EdgeInsets.symmetric(vertical: 16), child: Divider()),
              AmountRow(texts.extras, moneyText(context, Money(currency, (_sum * 100).round() / 100)), isLive: true),
            ],
          ]),
        ),
        const SizedBox(height: 16), ErrorNote(widget.error),
        Wrap(spacing: 12, runSpacing: 12, children: [
          SunButton(
            label: _isSame || widget.isBooked ? texts.continueToPayment : texts.continueLabel, isBusy: widget.isBusy,
            onPressed: widget.isBooked && _all.isEmpty ? null : () => widget.onDone(_all, _isSame)),
          OutlinedButton(
            style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)), onPressed: widget.isBusy ? null : widget.onBack, child: Text(texts.back)),
        ]),
      ]),
    );
  }
}
