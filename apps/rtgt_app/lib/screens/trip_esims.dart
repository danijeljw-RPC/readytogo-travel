import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../esims.dart';
import '../l10n/app_localizations.dart';
import '../session.dart';
import '../theme.dart';
import '../widgets.dart';
import 'esim_planner.dart';
import 'esims.dart' show WithPlaces;
import 'trips.dart';

String tripEsimsPath(String tripId) => '/trips/$tripId/esims';

String orderStateText(Texts texts, EsimOrderState state) => switch (state) {
      EsimOrderState.unpaid => texts.statusUnpaid, EsimOrderState.processing => texts.paymentProcessing, EsimOrderState.paid => texts.orderPaid,
      EsimOrderState.cancelled => texts.statusCancelled, EsimOrderState.expired => texts.orderExpired,
    };

/// What was ordered for a trip and still counts. The trip stands without it, so a failure is not shown.
Future<List<EsimOrder>> tripOrders(Session session, String tripId) async {
  if (!session.esimsEnabled) return const [];
  try {
    return [for (final order in await session.api.esimOrdersFor(tripId)) if (!const {EsimOrderState.cancelled, EsimOrderState.expired}.contains(order.state)) order];
  } on ApiFailure {
    return const [];
  }
}

/// The eSIMs of a trip, apart from its bookings: they are orders of their own.
class TripEsims extends StatelessWidget {
  const TripEsims(this.tripId, this.orders, {super.key, required this.canBuy});

  final String tripId;
  final List<EsimOrder> orders;
  final bool canBuy;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
        Heading(context.texts.esims, style: context.type.headlineSmall),
        if (orders.isNotEmpty) _Orders(orders),
        if (canBuy) OutlinedButton.icon(onPressed: () => context.go(tripEsimsPath(tripId)), icon: const Icon(Icons.sim_card_outlined, size: 20), label: Text(context.texts.findEsims)),
      ]);
}

class _Orders extends StatelessWidget {
  const _Orders(this.orders);

  final List<EsimOrder> orders;

  @override
  Widget build(BuildContext context) => Column(spacing: 12, children: [
        for (final order in orders)
          MergeSemantics(
            child: Semantics(
              button: true,
              child: Panel(
                onTap: () => context.go('/esims/orders/${order.id}'),
                child: SizedBox(
                  width: double.infinity,
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
                    for (final name in {for (final unit in order.units) unit.plan.name}) Text(asWritten(context, name), style: context.type.titleMedium),
                    Text([context.texts.deviceCount({for (final unit in order.units) unit.device}.length), orderStateText(context.texts, order.state)].join(' · '), style: context.font(16, color: Brand.muted)),
                  ]),
                ),
              ),
            ),
          ),
      ]);
}

/// The planner, filled in with the trip. All of it can be changed, and nothing is looked for or bought before the customer says so.
class TripEsimsPage extends StatelessWidget {
  const TripEsimsPage(this.tripId, {super.key});

  final String tripId;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return WithPlaces(
      header: [BackLink(texts.backToTrip, () => context.go('/trips/$tripId')), const SizedBox(height: 12), PageTitle(texts.esimsForTrip)],
      builder: (context, places) => Loaded(
        load: () async {
          final session = context.session;
          return (await session.api.esimTripPlan(tripId), await tripOrders(session, tripId));
        },
        builder: (context, found, _) {
          final (plan, orders) = found;
          return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            if (orders.isNotEmpty) ...[
              Heading(texts.alreadyBought, style: context.type.headlineSmall), const SizedBox(height: 14), _Orders(orders), const SizedBox(height: 28),
            ],
            if (plan.unplaced.isNotEmpty) ...[
              Wrap(spacing: 8, runSpacing: 8, children: [for (final name in plan.unplaced) Tag.caution(texts.addCountryOf(name), icon: Icons.add_location_alt_outlined)]), const SizedBox(height: 16),
            ],
            EsimPlanner(places, trip: plan),
          ]);
        },
      ),
    );
  }
}
