import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'theme.dart';
import 'widgets.dart';

/// A name on the booking of a stay. Without a room it is who booked.
typedef BookedName = ({int? room, String given, String family});
typedef NameChange = ({int? room, String from, String to, String status});
typedef GuestNames = ({List<BookedName> names, List<NameChange> changes});

String _full(Json name) => '${name['givenName']} ${name['familyName']}';
GuestNames _names(dynamic json) => (
      names: [for (final each in ((json as Json)['names'] as List).cast<Json>()) (room: each['roomNumber'] as int?, given: each['givenName'] as String, family: each['familyName'] as String)],
      changes: [
        for (final each in (json['changes'] as List).cast<Json>())
          (room: each['roomNumber'] as int?, from: _full(each['from'] as Json), to: _full(each['to'] as Json), status: each['status'] as String),
      ],
    );

extension GuestNamesApi on Api {
  String _at(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}/names';
  Future<GuestNames> guestNames(Booking booking) async => _names(await get(_at(booking)));
  Future<GuestNames> changeGuestName(Booking booking, BookedName name) async =>
      _names(await postOnce(_at(booking), {'roomNumber': name.room, 'givenName': name.given, 'familyName': name.family}));
}

String _whose(BuildContext context, int? room) => room == null ? context.texts.whoBooked : context.texts.roomNumber(room);

/// The names that the hotel has. Takes no room while none can be changed and none was.
class GuestNamesView extends StatefulWidget {
  const GuestNamesView(this.booking, {super.key});

  final Booking booking;

  @override
  State<GuestNamesView> createState() => _GuestNamesViewState();
}

class _GuestNamesViewState extends State<GuestNamesView> {
  GuestNames? _all;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  @override
  void didUpdateWidget(GuestNamesView old) {
    super.didUpdateWidget(old);
    if (old.booking.id != widget.booking.id || old.booking.state != widget.booking.state) WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_read()));
  }

  /// The booking stands without these, so a failure is not shown.
  Future<void> _read() async {
    if (!mounted) return;
    final booking = widget.booking;
    try {
      final all = await context.session.api.guestNames(booking);
      if (mounted && booking.id == widget.booking.id) setState(() => _all = all);
    } on ApiFailure {
      return;
    }
  }

  Future<void> _change(BookedName name) async {
    final all = await showAbout<GuestNames>(context, (_) => _NameDialog(booking: widget.booking, name: name, api: context.session.api));
    if (all != null && mounted) setState(() => _all = all);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final (:names, :changes) = _all ?? (names: const <BookedName>[], changes: const <NameChange>[]);
    if (names.isEmpty && changes.isEmpty) return const SizedBox();
    final muted = context.font(16, color: Brand.muted);
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            Heading(texts.namesOnBooking, style: context.type.titleLarge),
            for (final name in names)
              Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 6, children: [
                MergeSemantics(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(_whose(context, name.room), style: muted), Text(ownDirection(context, '${name.given} ${name.family}'), style: context.type.titleMedium),
                  ]),
                ),
                OutlinedButton(onPressed: () => _change(name), child: Text(texts.deskName, semanticsLabel: '${texts.deskName}: ${_whose(context, name.room)}')),
              ]),
            for (final (:room, :from, :to, :status) in changes)
              MergeSemantics(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${_whose(context, room)}: ${ownDirection(context, from)} → ${ownDirection(context, to)}'),
                  Text(switch (status) {
                    'Accepted' => texts.requestAccepted, 'Declined' => texts.requestDeclined, 'Sent' => texts.nameSent, _ => texts.requestRequested,
                  }, style: muted),
                ]),
              ),
          ]),
        ),
      ),
    );
  }
}

class _NameDialog extends StatefulWidget {
  const _NameDialog({required this.booking, required this.name, required this.api});

  final Booking booking;
  final BookedName name;
  final Api api;

  @override
  State<_NameDialog> createState() => _NameDialogState();
}

class _NameDialogState extends State<_NameDialog> with Sending {
  late final _given = TextEditingController(text: widget.name.given);
  late final _family = TextEditingController(text: widget.name.family);

  @override
  void dispose() {
    _given.dispose();
    _family.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    late GuestNames all;
    final isSent = await send(() async => all = await widget.api.changeGuestName(widget.booking, (room: widget.name.room, given: _given.text.trim(), family: _family.text.trim())));
    if (isSent && mounted) Navigator.pop(context, all);
  }

  /// The same rule as the server's.
  String? _name(String text) => RegExp(r'\p{L}', unicode: true).hasMatch(text) && !RegExp(r'[\d<>]').hasMatch(text) ? null : context.texts.errorNameInvalid;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(title: '${texts.deskName}: ${_whose(context, widget.name.room)}', action: texts.save, onSend: _save, isBusy: isBusy, error: error, children: [
        LabelledField(label: texts.givenNames, controller: _given, maxLength: 100, isPrivate: true, validator: _name),
        LabelledField(label: texts.familyName, controller: _family, maxLength: 100, isPrivate: true, validator: _name),
      ]),
    );
  }
}
