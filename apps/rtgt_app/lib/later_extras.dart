import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'extras.dart';
import 'screens/bookings.dart';
import 'widgets.dart';

/// Seats and bags that wait to be paid for, or for the airline.
typedef PendingExtras = ({bool isPaid, Money total, Uri? page, List<({String travellerId, String text})> extras});

/// What can be added to a flight whose tickets are issued, and what is under way.
class LaterExtras {
  LaterExtras.fromJson(Json json)
      : offered = OfferedExtras.fromJson(json),
        pending = switch (json['pending'] as Json?) {
          null => null,
          final pending => (
              isPaid: pending['status'] != 'AwaitingPayment', total: Money(pending['currency'] as String, (pending['total'] as num).toDouble()),
              page: pending['paymentUrl'] == null ? null : Uri.parse(pending['paymentUrl'] as String),
              extras: [for (final extra in pending['extras'] as List) (travellerId: (extra as Json)['travellerId'] as String, text: BookedExtra.fromJson(extra).text)],
            ),
        };

  final OfferedExtras offered;
  final PendingExtras? pending;
}

extension LaterExtrasApi on Api {
  String _at(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}/extras';
  Future<LaterExtras> laterExtras(Booking booking) async => LaterExtras.fromJson(await get(_at(booking)) as Json);

  /// Replaces what waits to be paid for. Gives the page to pay on, or null when nothing was chosen.
  Future<Uri?> chooseLater(Booking booking, List<ChosenExtra> chosen) async {
    final page = (await putOnce(_at(booking), {
      'returnTo': 'app', 'extras': [for (final (:travellerId, :extraId, :quantity) in chosen) {'travellerId': travellerId, 'extraId': extraId, 'quantity': quantity}],
    }) as Json)['paymentUrl'] as String?;
    return page == null ? null : Uri.parse(page);
  }
}

/// Takes no room while there is nothing to add and nothing under way.
class LaterExtrasView extends StatefulWidget {
  const LaterExtrasView(this.booking, {super.key});

  final Booking booking;

  @override
  State<LaterExtrasView> createState() => _LaterExtrasViewState();
}

class _LaterExtrasViewState extends State<LaterExtrasView> with Sending {
  LaterExtras? _all;
  bool _isChoosing = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(LaterExtrasView old) {
    super.didUpdateWidget(old);
    if (!identical(old.booking, widget.booking) && !_isChoosing) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without these, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final all = await context.session.api.laterExtras(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _all = all);
    } on ApiFailure {
      return;
    }
  }

  Future<void> _choose(List<ChosenExtra> chosen) => send(checksForm: false, () async {
        final session = context.session;
        final page = await session.api.chooseLater(widget.booking, chosen);
        if (mounted) setState(() => _isChoosing = false);
        await _read();
        if (page != null) await session.openPage(page);
      });

  /// It may have been paid for in another window since.
  Future<void> _pay() => send(checksForm: false, () async {
        final session = context.session;
        await _read();
        if (_all?.pending?.page case final page?) await session.openPage(page);
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final all = _all;
    if (all == null || (all.pending == null && !all.offered.hasChoice)) return const SizedBox();
    final LaterExtras(:offered, :pending) = all;
    if (_isChoosing) {
      return Padding(
        padding: const EdgeInsets.only(top: 20),
        child: ExtrasStep(
          offered: offered, names: widget.booking.names, included: null, isBusy: isBusy, error: error, isBooked: true,
          onDone: (chosen, _) => unawaited(_choose(chosen)), onBack: () => setState(() => _isChoosing = false)),
      );
    }
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.extras, style: context.type.titleLarge),
            if (pending != null) ...[
              for (final MapEntry(key: id, value: name) in widget.booking.names.entries)
                if (pending.extras.any((extra) => extra.travellerId == id)) Fact(name, [for (final extra in pending.extras) if (extra.travellerId == id) extra.text]),
              AmountRow(texts.total, moneyText(context, pending.total)),
              if (pending.isPaid) ...[Text(texts.statusConfirming, style: context.type.titleMedium), Text(texts.doNotPayAgain)],
            ],
            if (error != null) ErrorNote(error),
            if (pending == null || !pending.isPaid)
              Wrap(spacing: 12, runSpacing: 12, children: [
                if (pending?.page != null) SunButton(label: texts.payNow, onPressed: _pay, isBusy: isBusy),
                if (offered.hasChoice)
                  OutlinedButton(onPressed: isBusy ? null : () => setState(() => _isChoosing = true), child: Text(pending == null ? texts.addSeatsOrBags : texts.changeExtras)),
                if (pending != null) OutlinedButton(onPressed: isBusy ? null : () => _choose(const []), child: Text(texts.removeExtras)),
              ]),
          ]),
        ),
      ),
    );
  }
}
