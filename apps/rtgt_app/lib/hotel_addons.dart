import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'esims.dart';
import 'fields.dart';
import 'screens/my_esims.dart';
import 'widgets.dart';

/// An eSIM and a ride voucher that the supplier of a stay sells with it. Neither is ever refundable once delivered.
typedef AddOnChoice = ({int? esim, double? ride});
typedef EsimOffer = ({int id, String name, int? days, Money price});

/// What can be added to a stay before it is paid for, and what was chosen.
class OfferedAddOns {
  OfferedAddOns.fromJson(Json json)
      : number = json['revisionNumber'] as int,
        esims = [
          for (final each in (json['esims'] as List).cast<Json>())
            (id: each['id'] as int, name: each['name'] as String, days: (each['validityDays'] as num?)?.round(), price: Money(json['currency'] as String, (each['price'] as num).toDouble())),
        ],
        rides = [for (final value in json['rides'] as List) Money(json['currency'] as String, (value as num).toDouble())],
        chosen = (esim: (json['chosen'] as Json)['esimPackageId'] as int?, ride: ((json['chosen'] as Json)['rideValue'] as num?)?.toDouble());

  /// Of the price that the customer sees.
  final int number;
  final List<EsimOffer> esims;
  final List<Money> rides;
  final AddOnChoice chosen;
}

/// How to use one that was bought. Null for both until it is delivered.
typedef DeliveredAddOn = ({String kind, EsimInstallation? installation, Uri? page});

extension AddOnsApi on Api {
  Future<OfferedAddOns> offeredAddOns(Booking booking) async => OfferedAddOns.fromJson(await get('v1/checkouts/${booking.id}/add-ons') as Json);

  /// Replaces both of them.
  Future<Booking> changeAddOns(Booking booking, AddOnChoice choice) async => Booking.fromJson(
      await putOnce('v1/checkouts/${booking.id}/add-ons', {'revisionNumber': booking.number, 'esimPackageId': choice.esim, 'rideValue': choice.ride}) as Json);

  Future<List<DeliveredAddOn>> deliveredAddOns(Booking booking) async => [
        for (final each in ((await get('v1/checkouts/${booking.id}/components/${booking.componentId}/add-ons') as Json)['addOns'] as List).cast<Json>())
          (
            kind: each['kind'] as String, installation: each['installation'] == null ? null : EsimInstallation.fromJson(each['installation'] as Json),
            page: each['url'] == null ? null : Uri.parse(each['url'] as String),
          ),
      ];
}

/// The name of one in the language of the customer. Brands stay as they are.
String addOnName(BuildContext context, String kind) => kind == 'esim' ? 'eSIM' : context.texts.uberVoucher;

/// Chooses them. Each choice is another price.
class AddOnFields extends StatelessWidget {
  const AddOnFields({super.key, required this.offered, required this.isBusy, required this.onChanged, required this.esimFocus, required this.rideFocus});

  final OfferedAddOns offered;
  final bool isBusy;
  final void Function(AddOnChoice choice, FocusNode focus) onChanged;
  final FocusNode esimFocus;
  final FocusNode rideFocus;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final OfferedAddOns(:esims, :rides, :chosen) = offered;
    return FieldRow([
      if (esims.isNotEmpty)
        ChoiceField<int>(
          key: ValueKey(('esim', chosen.esim)), label: addOnName(context, 'esim'), value: chosen.esim ?? 0, isEnabled: !isBusy, focus: esimFocus,
          options: {
            0: texts.noAddOn,
            for (final (:id, :name, :days, :price) in esims) id: [name, if (days != null) texts.dayCount(days), moneyText(context, price)].join(' · '),
          },
          onChanged: (id) => onChanged((esim: id == 0 ? null : id, ride: chosen.ride), esimFocus)),
      if (rides.isNotEmpty)
        ChoiceField<double>(
          key: ValueKey(('ride', chosen.ride)), label: addOnName(context, 'ride'), value: chosen.ride ?? 0, isEnabled: !isBusy, focus: rideFocus,
          options: {0: texts.noAddOn, for (final ride in rides) ride.amount: moneyText(context, ride)},
          onChanged: (value) => onChanged((esim: chosen.esim, ride: value == 0 ? null : value), rideFocus)),
    ]);
  }
}

/// What was bought with a stay: where each stands, and how to use it.
class BoughtAddOnsView extends StatefulWidget {
  const BoughtAddOnsView(this.booking, {super.key});

  final Booking booking;

  @override
  State<BoughtAddOnsView> createState() => _BoughtAddOnsViewState();
}

class _BoughtAddOnsViewState extends State<BoughtAddOnsView> with Sending {
  List<DeliveredAddOn> _delivered = const [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(BoughtAddOnsView old) {
    super.didUpdateWidget(old);
    if (!identical(old.booking, widget.booking)) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  Future<void> _read() => send(checksForm: false, () async {
        final booking = widget.booking;
        final delivered = await context.session.api.deliveredAddOns(booking);
        if (mounted && booking.id == widget.booking.id) setState(() => _delivered = delivered);
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      for (final extra in widget.booking.extras) ...[
        const SizedBox(height: 20),
        Panel(
          child: SizedBox(
            width: double.infinity,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
              Heading(addOnName(context, extra.category), style: context.type.titleLarge),
              Text(extra.textFor(context, isBooked: true)),
              for (final one in _delivered)
                if (one.kind == extra.category && one.page != null) SunButton(label: texts.openVoucher, onPressed: () => context.session.openLink(one.page!)),
            ]),
          ),
        ),
        for (final one in _delivered)
          if (one.kind == extra.category && one.installation != null) Padding(padding: const EdgeInsets.only(top: 12), child: EsimInstaller(one.installation!)),
      ],
      ErrorNote(error),
    ]);
  }
}
