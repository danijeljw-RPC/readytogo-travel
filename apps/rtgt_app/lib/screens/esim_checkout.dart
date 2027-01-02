import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../esims.dart';
import '../rewards.dart';
import '../theme.dart';
import '../widgets.dart';
import 'bookings.dart';
import 'esim_planner.dart';
import 'esims.dart';
import 'my_esims.dart' show topUpsPath;
import 'trip_esims.dart';

/// As many eSIMs as the server takes in one order.
const mostEsimsAtOnce = 50;

/// Holds the prices of these plans, and opens the page that sells them.
class BuyButton extends StatefulWidget {
  const BuyButton(this.currency, this.wishes, {super.key, this.tripId, this.topUpOf, this.cruise});

  final String currency;
  final List<EsimWish> wishes;

  /// The trip that they are for, if any.
  final String? tripId;

  /// The eSIM that gets the plan, if it is for one that the customer has.
  final String? topUpOf;

  /// The cruise that they are for, if any.
  final EsimCruise? cruise;

  @override
  State<BuyButton> createState() => _BuyButtonState();
}

class _BuyButtonState extends State<BuyButton> with Sending {
  Future<void> _buy() => send(() async {
        final quote = await context.session.api.quoteEsims(widget.currency, widget.wishes, tripId: widget.tripId, topUpOf: widget.topUpOf, cruise: widget.cruise);
        if (mounted) unawaited(context.push('/esims/quotes/${quote.id}'));
      });

  @override
  Widget build(BuildContext context) {
    final count = widget.wishes.fold<int>(0, (sum, wish) => sum + wish.count * wish.plans.length);
    final isTooMany = count > mostEsimsAtOnce;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
      ErrorNote(isTooMany ? context.texts.mostEsims('$mostEsimsAtOnce', '$count') : error),
      SunButton(label: context.texts.buy, onPressed: isTooMany ? null : _buy, isBusy: isBusy),
    ]);
  }
}

/// What is about to be bought, how many points to use, and on to the payment.
class EsimCheckoutPage extends StatelessWidget {
  const EsimCheckoutPage(this.id, {super.key});

  final String id;

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    return Loaded(
      load: () async => (await session.api.esimQuote(id), await EsimApi.places(session)),
      builder: (context, found, reload) => switch (found.$1.orderId) {
        final order? => _Moved('/esims/orders/$order'), null => _Checkout(found.$1, found.$2, reload: reload),
      },
    );
  }
}

/// Goes on to another page, for an address whose time has passed.
class _Moved extends StatefulWidget {
  const _Moved(this.address);

  final String address;

  @override
  State<_Moved> createState() => _MovedState();
}

class _MovedState extends State<_Moved> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) context.go(widget.address); });
  }

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}

class _Checkout extends StatefulWidget {
  const _Checkout(this.quote, this.places, {required this.reload});

  final EsimQuote quote;
  final EsimPlaces places;
  final Future<void> Function() reload;

  @override
  State<_Checkout> createState() => _CheckoutState();
}

class _CheckoutState extends State<_Checkout> with Sending {
  late bool _areReady = widget.quote.topUpOf != null;

  /// Nothing can be bought from this quote any more.
  bool _isOver = false;

  /// Null when the customer has none to use, or that is not known yet.
  EsimPoints? _usable;
  PointsChoice? _chosen;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _findPoints());
  }

  /// The plans can be bought without points, so a failure is not shown.
  Future<void> _findPoints() async {
    if (!mounted || !context.session.pointsAtCheckoutEnabled) return;
    try {
      final found = await context.session.api.esimPoints(widget.quote);
      if (mounted) setState(() => _usable = found);
    } on ApiFailure {
      return;
    }
  }

  Future<void> _choosePoints(EsimPoints usable) async {
    final chosen = await showAbout<PointsChoice>(context, (_) => _PointsDialog(widget.quote, usable, entered: _chosen?.points));
    if (chosen != null && mounted) setState(() { _chosen = chosen; error = null; });
  }

  static const _ends = {'quote_expired', 'quote_not_found', 'total_mismatch', 'plan_changed', 'plan_unavailable'};

  Future<void> _buy() => send(() async {
        final session = context.session;
        final quote = widget.quote;
        try {
          // The same quote always gives the same order, so this can be sent again.
          final order = await session.api.orderEsims(quote, _chosen);
          final page = order.state == EsimOrderState.unpaid ? await session.api.esimPaymentPage(order.id) : null;
          if (!mounted) return;
          // Whoever comes back without paying finds the order.
          context.go('/esims/orders/${order.id}');
          if (page != null) await session.openPage(page);
        } on ApiFailure catch (failure) {
          // It was ordered in another window, or with other points.
          if (const {'order_already_placed', 'order_not_payable'}.contains(failure.code)) return widget.reload();
          if (mounted && _ends.contains(failure.code)) setState(() => _isOver = true);
          rethrow;
        }
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final EsimQuote(:units, :total, :expiresAt, :topUpOf, :cruise) = widget.quote;
    final plans = topUpOf == null ? EsimSection.plan.address : topUpsPath(topUpOf);
    final chosen = _chosen;
    final usable = _usable;
    final toPay = chosen?.toPay ?? total;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.back, () => context.canPop() ? context.pop() : context.go(plans)), const SizedBox(height: 12),
      Heading(texts.reviewBooking, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 20),
      ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 760),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Panel(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
              if (cruise != null) _Cruise(cruise, widget.places),
              _Units(units, widget.places),
              if (usable != null) ...[
                SizedBox(
                  width: double.infinity,
                  child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
                    MergeSemantics(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(texts.points, style: context.font(16, color: Brand.muted)),
                        Text(pointsText(context, chosen?.points ?? usable.balance), style: context.font(17, weight: 650)),
                      ]),
                    ),
                    if (chosen == null)
                      OutlinedButton(onPressed: isBusy ? null : () => _choosePoints(usable), child: Text(texts.usePoints))
                    else
                      Wrap(spacing: 8, runSpacing: 8, children: [
                        OutlinedButton(onPressed: isBusy ? null : () => _choosePoints(usable), child: Text(texts.change)),
                        OutlinedButton(
                          onPressed: isBusy ? null : () => setState(() { _chosen = null; error = null; }),
                          child: Text(texts.remove, semanticsLabel: '${texts.remove} ${pointsText(context, chosen.points)}')),
                      ]),
                  ]),
                ),
                const Divider(),
              ],
              _Amounts(total: total, toPay: toPay, label: texts.totalToPay, isLive: true),
              _Seller(detail: texts.priceUntil(clockText(context, expiresAt.toLocal()))),
            ]),
          ),
          const SizedBox(height: 12),
          if (topUpOf == null) TickRow(label: texts.devicesReady, value: _areReady, onChanged: (value) { if (!isBusy) setState(() => _areReady = value); }),
          const SizedBox(height: 16), ErrorNote(error),
          if (_isOver)
            SunButton(label: texts.choosePlansAgain, onPressed: () => context.go(plans))
          else
            SunButton(label: toPay.amount == 0 ? texts.placeOrder : texts.continueToPayment, onPressed: _areReady ? _buy : null, isBusy: isBusy),
        ]),
      ),
    ]);
  }
}

/// Who the customer pays. It is not the seller of hotels and flights.
class _Seller extends StatelessWidget {
  const _Seller({this.detail});

  final String? detail;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, spacing: 16, runSpacing: 4, children: [
          Text('${context.texts.soldBy} ${context.texts.brand}', style: context.font(16, color: Brand.muted)),
          if (detail case final detail?) Text(detail, style: context.font(16, color: Brand.muted)),
        ]),
      );
}

class _Amounts extends StatelessWidget {
  const _Amounts({required this.total, required this.toPay, required this.label, this.points, this.isLive = false});

  final Money total;
  final Money toPay;
  final String label;
  final int? points;
  final bool isLive;

  @override
  Widget build(BuildContext context) => Column(spacing: 4, children: [
        if (toPay.amount != total.amount) ...[
          AmountRow(context.texts.price, moneyText(context, total)),
          AmountRow(
            context.texts.pointsUsed, asWritten(context, '−${moneyText(context, Money(total.currency, total.amount - toPay.amount))}'),
            detail: switch (points) { final points? => pointsText(context, points), null => null }),
        ],
        AmountRow(label, moneyText(context, toPay), isMain: true, isLive: isLive),
      ]);
}

/// The plans on each device. Devices with the same plans are shown once.
/// The cruise that the plans are for, with each port.
class _Cruise extends StatelessWidget {
  const _Cruise(this.cruise, this.places);

  final EsimCruiseDetails cruise;
  final EsimPlaces places;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final EsimCruiseDetails(:line, :ship, :calls, :seaDays, :isInPortOnly) = cruise;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
      if (ship != null || line != null) Heading([?ship, ?line].join(' · '), style: context.type.titleLarge),
      for (final (:port, :place, :from, :to) in calls)
        Text([
          [?port, places.nameOf(place)].join(', '), if (from != null && to != null) from == to ? shortDate(context, from) : '${shortDate(context, from)} – ${shortDate(context, to)}',
        ].join(' · ')),
      if (seaDays != null && seaDays > 0) Text(texts.seaDays(seaDays)),
      if (isInPortOnly) Tag.caution(texts.inPortOnly, icon: Icons.directions_boat_outlined),
      const Divider(),
    ]);
  }
}

class _Units extends StatelessWidget {
  const _Units(this.units, this.places);

  final List<EsimUnit> units;
  final EsimPlaces places;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final devices = <int, List<EsimUnit>>{};
    for (final unit in units) {
      (devices[unit.device] ??= []).add(unit);
    }
    final alike = <String, List<List<EsimUnit>>>{};
    for (final plans in devices.values) {
      (alike[plans.map((unit) => unit.likeness).join('\n')] ??= []).add(plans);
    }
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      for (final same in alike.values) ...[
        Heading(texts.deviceCount(same.length), style: context.type.titleLarge), const SizedBox(height: 10),
        for (final EsimUnit(:plan, :places, :from, :to, :isFailed, :refund) in same.first)
          Padding(
            padding: const EdgeInsets.only(bottom: 14),
            child: MergeSemantics(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 2, children: [
                SizedBox(
                  width: double.infinity,
                  child: Wrap(alignment: WrapAlignment.spaceBetween, spacing: 16, children: [
                    Text(asWritten(context, plan.name), style: context.type.titleMedium),
                    Text([moneyText(context, plan.price), if (same.length > 1) texts.perDevice].join(' '), style: context.type.titleMedium),
                  ]),
                ),
                PlanFacts(plan),
                if ([
                  if (from != null && to != null) from == to ? shortDate(context, from) : '${shortDate(context, from)} – ${shortDate(context, to)}',
                  if (places.isNotEmpty) placeNames(context, this.places, places),
                ] case final what when what.isNotEmpty) Text(what.join(' · ')),
                if (isFailed) Text(texts.esimNotDelivered, style: const TextStyle(color: Brand.error)),
                if (refund case EsimRefund(:final money, :final points, :final isComplete)) ...[
                  if (money.amount > 0) AmountRow(isComplete ? texts.refundPaid : texts.refundOnItsWay, moneyText(context, money)),
                  if (points > 0) AmountRow(texts.pointsReturned, pointsText(context, points)),
                ],
              ]),
            ),
          ),
        const Divider(),
      ],
    ]);
  }
}

/// Asks how many points to use. The API says what they are worth.
class _PointsDialog extends StatefulWidget {
  const _PointsDialog(this.quote, this.usable, {this.entered});

  final EsimQuote quote;
  final EsimPoints usable;
  final int? entered;

  @override
  State<_PointsDialog> createState() => _PointsDialogState();
}

class _PointsDialogState extends State<_PointsDialog> with Sending {
  late final _points = TextEditingController(text: widget.entered?.toString());

  @override
  void dispose() {
    _points.dispose();
    super.dispose();
  }

  int? _read(String text) => readPoints(withoutSeparators(text, thousandsMark(context)));

  String? _problem(String text) {
    final texts = context.texts;
    final EsimPoints(:smallest, :largest) = widget.usable;
    if (text.trim().isEmpty) return texts.errorRequired;
    return switch (_read(text)) {
      null => texts.errorWholeNumber,
      final points when points < smallest => texts.errorPayoutFewest(pointsText(context, smallest)),
      final points when points > largest => texts.errorPointsMost(pointsText(context, largest)),
      _ => null,
    };
  }

  Future<void> _apply() => send(() async {
        final choice = await context.session.api.esimPointsChoice(widget.quote, _read(_points.text)!);
        if (mounted) Navigator.pop(context, choice);
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final EsimPoints(:balance, :largest) = widget.usable;
    return Form(
      key: form,
      child: FormDialog(title: texts.usePoints, action: texts.apply, onSend: _apply, isBusy: isBusy, error: error, children: [
        AmountRow(texts.pointsAvailable, pointsText(context, balance)),
        LabelledField(
          label: texts.points, controller: _points, autofocus: true, validator: _problem, keyboard: TextInputType.number, textDirection: TextDirection.ltr, onSubmitted: _apply),
        OutlinedButton(onPressed: () => _points.text = '$largest', child: Text(texts.useAllPoints, semanticsLabel: '${texts.useAllPoints}, ${pointsText(context, largest)}')),
      ]),
    );
  }
}

/// An order: whether it is paid, and what it is for.
class EsimOrderPage extends StatelessWidget {
  const EsimOrderPage(this.id, {super.key});

  final String id;

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    return Loaded(
      load: () => EsimApi.places(session),
      // Read again and again while it waits.
      builder: (context, places, _) => Loaded(load: () => session.api.esimOrder(id), builder: (context, order, reload) => _Order(order, places, reload: reload)),
    );
  }
}

class _Order extends StatefulWidget {
  const _Order(this.order, this.places, {required this.reload});

  final EsimOrder order;
  final EsimPlaces places;
  final Future<void> Function() reload;

  @override
  State<_Order> createState() => _OrderState();
}

class _OrderState extends State<_Order> with Sending {
  Timer? _timer;
  int _checks = 0;
  late final AppLifecycleListener _lifecycle;

  bool get _isWaiting => const {EsimOrderState.unpaid, EsimOrderState.processing}.contains(widget.order.state);

  @override
  void initState() {
    super.initState();
    // On a phone the payment page opens over this one, and closing it says nothing.
    _lifecycle = AppLifecycleListener(onResume: () {
      _checks = 0;
      if (_isWaiting) unawaited(_look());
    });
    _watch();
  }

  @override
  void dispose() {
    _timer?.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  /// Most payments settle within a minute.
  void _watch() {
    _timer?.cancel();
    if (_isWaiting && _checks < 40) _timer = Timer(const Duration(seconds: 5), _look);
  }

  Future<void> _look() async {
    _timer?.cancel();
    _checks++;
    await _reload();
    if (mounted) _watch();
  }

  /// The page has the new one from the next frame on.
  Future<void> _reload() async {
    await widget.reload();
    await WidgetsBinding.instance.endOfFrame;
  }

  /// Does something with an order that waits. When it does not wait any more, that is shown instead of what went wrong.
  Future<void> _try(Future<void> Function() work) => send(() async {
        try {
          await work();
        } on ApiFailure {
          final before = widget.order.state;
          await _reload();
          if (mounted && widget.order.state == before) rethrow;
        }
      });

  Future<void> _pay() => _try(() async {
        final session = context.session;
        await session.openPage(await session.api.esimPaymentPage(widget.order.id));
      });

  Future<void> _cancel() async {
    final texts = context.texts;
    final api = context.session.api;
    if (!await confirm(context, title: texts.cancelOrderQuestion, keep: texts.keepOrder, action: texts.cancelOrder) || !mounted) return;
    await _try(() async {
      await api.cancelEsimOrder(widget.order.id);
      await widget.reload();
    });
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final EsimOrder(:state, :reference, :payUntil, :total, :toPay, :points, :units, :topUpOf, :cruise) = widget.order;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.esims, () => context.go(EsimSection.plan.address)), const SizedBox(height: 12),
      Panel(
        color: Brand.skyLight, padding: const EdgeInsets.all(28),
        child: SizedBox(
          width: double.infinity,
          child: Semantics(
            liveRegion: true,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(texts.esims, style: context.type.titleSmall), const SizedBox(height: 6),
              Heading(
                orderStateText(texts, state), style: context.isWide ? context.type.displaySmall : null),
              ...switch (state) {
                EsimOrderState.unpaid => [const SizedBox(height: 14), Text(texts.payBy(clockText(context, payUntil.toLocal())))],
                EsimOrderState.processing => [
                    const SizedBox(height: 14), Text(texts.waitForBank), const SizedBox(height: 18), const SizedBox(width: 240, child: LinearProgressIndicator()),
                  ],
                EsimOrderState.cancelled || EsimOrderState.expired => [const SizedBox(height: 14), Text(texts.notCharged)],
                EsimOrderState.paid => const [],
              },
            ]),
          ),
        ),
      ),
      const SizedBox(height: 20),
      Panel(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
          Fact(texts.orderNumber, [asWritten(context, reference)]),
          if (cruise != null) _Cruise(cruise, widget.places),
          _Units(units, widget.places),
          _Amounts(total: total, toPay: toPay, label: texts.total, points: points),
          if (points > 0 && const {EsimOrderState.cancelled, EsimOrderState.expired}.contains(state)) AmountRow(texts.pointsReturned, pointsText(context, points)),
          const _Seller(),
        ]),
      ),
      const SizedBox(height: 24), ErrorNote(error),
      Wrap(spacing: 12, runSpacing: 12, children: [
        if (state == EsimOrderState.paid) SunButton(label: texts.myEsims, onPressed: () => context.go([myEsimsPath, ?topUpOf].join('/'))),
        if (state == EsimOrderState.unpaid) SunButton(label: texts.payNow, onPressed: _pay, isBusy: isBusy),
        OutlinedButton(onPressed: () => context.go('/help/new'), child: Text(texts.getHelp)),
        if (state == EsimOrderState.unpaid)
          OutlinedButton(
            onPressed: isBusy ? null : _cancel, style: OutlinedButton.styleFrom(foregroundColor: Brand.error), child: Text(texts.cancelOrder)),
      ]),
    ]);
  }
}
