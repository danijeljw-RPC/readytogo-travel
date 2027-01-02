import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'flight_view.dart';
import 'widgets.dart';

/// What a traveller needs at the airport, and how the airline has changed the flights.
class TicketView extends StatefulWidget {
  const TicketView(this.booking, {super.key});

  final Booking booking;

  @override
  State<TicketView> createState() => _TicketViewState();
}

class _TicketViewState extends State<TicketView> with Sending {
  Ticket? _ticket;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(TicketView old) {
    super.didUpdateWidget(old);
    if (!identical(old.booking, widget.booking)) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without these, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final ticket = await context.session.api.ticket(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _ticket = ticket);
    } on ApiFailure {
      return;
    }
  }

  Future<void> _email() async {
    final isSent = await send(checksForm: false, () => context.session.api.emailItinerary(widget.booking));
    if (isSent && mounted) context.say(context.texts.itinerarySent(ownDirection(context, context.session.email)));
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final ticket = _ticket;
    if (ticket == null) return const SizedBox();
    final Ticket(:reference, :airlines, :issued, :changes) = ticket;
    List<String> lines(List<Segment> flights) => flights.isEmpty ? [texts.noFlights] : [
          for (final flight in flights)
            '${ownDirection(context, flight.flight)} · ${asWritten(context, '${flight.origin} – ${flight.destination}')} · ${dateText(context, flight.departure)} · ${asWritten(context, '${timesOf(context, [flight]).$1} – ${timesOf(context, [flight]).$2}')}',
        ];
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.yourReferences, style: context.type.titleLarge),
            SelectionArea(
              child: FactGrid(minimumWidth: 220, [
                if (airlines.isEmpty) Fact(texts.airlineReference, [texts.notGivenYet]),
                for (final (:airline, reference: code, :flights) in airlines) Fact('${texts.airlineReference} · ${ownDirection(context, flights.isEmpty ? airline : flights.join(', '))}', [ownDirection(context, code)]),
                if (reference != null) Fact(texts.bookingReference, [ownDirection(context, reference)]),
                if (issued != null) Fact(texts.ticketIssued, [dateText(context, issued)]),
              ]),
            ),
            for (final (:seen, :before, :after) in changes) ...[
              const Divider(),
              Text(texts.changedOn(dateText(context, seen)), style: context.type.titleMedium),
              FactGrid(minimumWidth: 260, [Fact(texts.before, lines(before)), Fact(texts.now, lines(after))]),
            ],
            ErrorNote(error),
            OutlinedButton.icon(onPressed: isBusy ? null : _email, icon: const Icon(Icons.mail_outline), label: Text(texts.emailItinerary)),
          ]),
        ),
      ),
    );
  }
}
