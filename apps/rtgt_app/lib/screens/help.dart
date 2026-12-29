import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show Bidi, DateFormat;
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../booking.dart';
import '../fields.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../widgets.dart';
import 'bookings.dart';
import 'trips.dart';

Map<String, String> _topics(Texts texts) => {
      'General': texts.topicGeneral, 'TravelWithin24Hours': texts.topicSoon, 'PaymentBookingMismatch': texts.topicPayment,
      'SupplierCancellationOrRelocation': texts.topicCancelled, 'TravellerSafety': texts.topicSafety, 'AccountOrOther': texts.topicAccount,
    };

String _momentText(BuildContext context, DateTime moment) => DateFormat.MMMd(Localizations.localeOf(context).toLanguageTag()).add_Hm().format(moment.toLocal());

class _StatusTag extends StatelessWidget {
  const _StatusTag(this.request);

  final HelpRequest request;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return switch (request.status) {
      'Closed' => Tag(texts.requestClosed, icon: Icons.check, color: Brand.muted, fill: Brand.white),
      'WaitingOnCustomer' => Tag(texts.requestAnswered, icon: Icons.mark_chat_unread_outlined, color: Brand.ink, fill: Brand.sun),
      _ => Tag(texts.requestOpen, icon: Icons.schedule, color: Brand.blue, fill: Brand.skyPale),
    };
  }
}

class HelpPage extends StatelessWidget {
  const HelpPage({super.key});

  @override
  Widget build(BuildContext context) => Loaded(load: context.session.api.helpRequests, builder: (context, requests, _) => _Requests(requests));
}

class _Requests extends StatefulWidget {
  const _Requests(this.requests);

  final List<HelpRequest> requests;

  @override
  State<_Requests> createState() => _RequestsState();
}

class _RequestsState extends State<_Requests> {
  bool _isArchive = false;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final archived = widget.requests.where((request) => request.isArchived).length;
    final shown = widget.requests.where((request) => request.isArchived == _isArchive).toList();
    final button = SunButton(label: texts.newRequest, icon: Icons.add, onPressed: () => context.go('/help/new'));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      PageTitle(texts.yourRequests, action: shown.isEmpty ? null : button),
      if (shown.isEmpty) EmptyScene(scene: 'support', message: texts.noRequests, action: button),
      for (final request in shown) Padding(padding: const EdgeInsets.only(bottom: 10), child: _RequestRow(request)),
      if (archived > 0 || _isArchive)
        Padding(
          padding: const EdgeInsets.only(top: 12),
          child: OutlinedButton(
            onPressed: () => setState(() => _isArchive = !_isArchive), child: Text(_isArchive ? texts.currentRequests : texts.archivedRequests(archived))),
        ),
    ]);
  }
}

class _RequestRow extends StatelessWidget {
  const _RequestRow(this.request);

  final HelpRequest request;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(_topics(texts)[request.category] ?? texts.topicGeneral, style: context.type.titleMedium),
      Text(request.latest, maxLines: 1, overflow: TextOverflow.ellipsis, style: context.font(16, color: Brand.muted)),
    ]);
    final time = Text(_momentText(context, request.updated), style: context.font(15, color: Brand.muted));
    return Panel(
      onTap: () => context.go('/help/${request.id}'), padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 14),
      child: context.isWide
          ? Row(spacing: 20, children: [Expanded(child: words), _StatusTag(request), SizedBox(width: 110, child: time)])
          : Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
              words,
              SizedBox(
                width: double.infinity,
                child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 12, runSpacing: 6, children: [_StatusTag(request), time]),
              ),
            ]),
    );
  }
}

class _MessageField extends StatelessWidget {
  const _MessageField({required this.controller, required this.validator, this.label, this.lines = 4});

  final TextEditingController controller;
  final String? Function(String) validator;
  final String? label;
  final int lines;

  @override
  Widget build(BuildContext context) => Labelled(
        label: label ?? context.texts.message,
        child: TextFormField(
          controller: controller, minLines: lines, maxLines: 10, maxLength: 4000, textCapitalization: TextCapitalization.sentences,
          decoration: const InputDecoration(counterText: ''), validator: (value) => validator(value ?? '')),
      );
}

/// The booking a request is about. Shows nothing when it cannot be found.
class _AboutBooking extends StatefulWidget {
  const _AboutBooking(this.id);

  final String id;

  @override
  State<_AboutBooking> createState() => _AboutBookingState();
}

class _AboutBookingState extends State<_AboutBooking> {
  Booking? _booking;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_booking == null) unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final booking = await context.session.api.booking(widget.id);
      if (mounted) setState(() => _booking = booking);
    } on ApiFailure {
      // The request works without it.
    }
  }

  @override
  Widget build(BuildContext context) => switch (_booking) {
        null => const SizedBox.shrink(),
        final booking => Padding(padding: const EdgeInsets.only(bottom: 20), child: BookingCard(booking)),
      };
}

class NewRequestPage extends StatefulWidget {
  const NewRequestPage({super.key, this.bookingId});

  final String? bookingId;

  @override
  State<NewRequestPage> createState() => _NewRequestPageState();
}

class _NewRequestPageState extends State<NewRequestPage> with Sending {
  final _message = TextEditingController();
  String _topic = 'General';

  @override
  void dispose() {
    _message.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final session = context.session;
    late final HelpRequest request;
    final isSent = await send(() async => request = await session.api.askForHelp(
        name: session.name, category: _topic, message: _message.text.trim(), bookingId: widget.bookingId));
    if (isSent && mounted) context.go('/help/${request.id}');
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.help, () => context.go('/help')), const SizedBox(height: 12),
      Heading(texts.newRequest, style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 24),
      ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 640),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (widget.bookingId case final id?) _AboutBooking(id),
          Form(
            key: form,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
              ChoiceField<String>(label: texts.requestTopic, value: _topic, options: _topics(texts), onChanged: (value) => _topic = value),
              _MessageField(controller: _message, validator: notBlank), ErrorNote(error),
              SunButton(label: texts.send, onPressed: _send, isBusy: isBusy),
            ]),
          ),
        ]),
      ),
    ]);
  }
}

class RequestPage extends StatelessWidget {
  const RequestPage({super.key, required this.id});

  final String id;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.help, () => context.go('/help')), const SizedBox(height: 12),
      Loaded(load: () => context.session.api.helpRequest(id), builder: (context, request, _) => _Conversation(request)),
    ]);
  }
}

class _Conversation extends StatefulWidget {
  const _Conversation(this.request);

  final HelpRequest request;

  @override
  State<_Conversation> createState() => _ConversationState();
}

class _ConversationState extends State<_Conversation> with Sending {
  final _message = TextEditingController();
  final _end = GlobalKey();
  late HelpRequest _request = widget.request;

  @override
  void initState() {
    super.initState();
    _showEnd();
  }

  @override
  void dispose() {
    _message.dispose();
    super.dispose();
  }

  /// The newest message and the reply box are what people come for.
  void _showEnd() => WidgetsBinding.instance.addPostFrameCallback((_) {
        final end = _end.currentContext;
        if (end != null && end.mounted) unawaited(Scrollable.ensureVisible(end, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd));
      });

  Future<bool> _change(Future<HelpRequest> Function(Api api) work, {bool checksForm = false}) => send(() async {
        final next = await work(context.session.api);
        if (mounted) setState(() => _request = next);
      }, checksForm: checksForm);

  Future<void> _send() async {
    if (!await _change((api) => api.addMessage(_request.id, _message.text.trim()), checksForm: true)) return;
    _message.clear();
    _showEnd();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final id = _request.id;
    final isClosed = _request.status == 'Closed';
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 820),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Heading(_topics(texts)[_request.category] ?? texts.topicGeneral), const SizedBox(height: 10),
        _StatusTag(_request), const SizedBox(height: 20),
        if (_request.bookingId case final booking?) _AboutBooking(booking),
        for (final message in _request.messages.where((message) => !message.isFromSystem)) Bubble(message),
        const SizedBox(height: 8),
        if (isClosed) ...[
          Panel(
            color: Brand.skyPale,
            child: SizedBox(
              width: double.infinity,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
                Heading(texts.howDidWeDo, style: context.type.titleLarge),
                StarPicker(value: _request.rating, onPicked: isBusy ? null : (stars) => _change((api) => api.rateRequest(id, stars))),
              ]),
            ),
          ),
          const SizedBox(height: 20),
        ],
        Form(
          key: form,
          child: Column(key: _end, crossAxisAlignment: CrossAxisAlignment.start, spacing: 14, children: [
            _MessageField(controller: _message, validator: notBlank, label: isClosed ? texts.stillNeedHelp : null, lines: 3),
            if (error != null) ErrorNote(error),
            Wrap(spacing: 12, runSpacing: 12, children: [
              SunButton(label: texts.send, onPressed: _send, isBusy: isBusy),
              for (final (label, action) in [
                if (!isClosed) (texts.closeRequest, 'close') else if (_request.isArchived) (texts.restore, 'restore') else (texts.archive, 'archive'),
              ])
                OutlinedButton(
                  style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)),
                  onPressed: isBusy ? null : () => _change((api) => api.changeRequest(id, action)), child: Text(label)),
            ]),
          ]),
        ),
      ]),
    );
  }
}

/// One message: the customer's own at the end of the line, ours at the start.
class Bubble extends StatelessWidget {
  const Bubble(this.message, {super.key});

  final Message message;

  @override
  Widget build(BuildContext context) {
    const round = Radius.circular(18);
    const square = Radius.circular(4);
    final Message(:isOurs, :body) = message;
    return Align(
      alignment: isOurs ? AlignmentDirectional.centerStart : AlignmentDirectional.centerEnd,
      child: FractionallySizedBox(
        widthFactor: .86,
        child: Align(
          alignment: isOurs ? AlignmentDirectional.centerStart : AlignmentDirectional.centerEnd,
          child: Container(
            margin: const EdgeInsets.only(bottom: 14), padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
            decoration: BoxDecoration(
              color: isOurs ? Brand.white : Brand.skyLight, border: Border.all(color: Brand.outline, width: 2),
              borderRadius: BorderRadiusDirectional.only(topStart: round, topEnd: round, bottomStart: isOurs ? square : round, bottomEnd: isOurs ? round : square),
            ),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, spacing: 4, children: [
              Text('${isOurs ? context.texts.ourTeam : context.texts.you} · ${_momentText(context, message.at)}', style: context.font(15, color: Brand.muted)),
              SelectionArea(child: LinkedText(body)),
            ]),
          ),
        ),
      ),
    );
  }
}

/// Splits a message into plain text and web addresses. An address is only a link when what it shows is where it leads:
/// one with a sign-in part ("https://bank.example@evil.example") or look-alike letters stays plain text.
List<({String text, Uri? link})> linkParts(String message) {
  final parts = <({String text, Uri? link})>[];
  var end = 0;
  for (final match in RegExp('\\bhttps?://[^\\s<>"\'`]+', caseSensitive: false).allMatches(message)) {
    // Full stops and closing brackets after an address belong to the sentence.
    var text = match[0]!.replaceFirst(RegExp(r'[.,;:!?]+$'), '');
    if (text.endsWith(')') && !text.contains('(')) text = text.replaceFirst(RegExp(r'[).,;:!?]+$'), '');
    final uri = Uri.tryParse(text);
    if (uri == null || uri.host.isEmpty || uri.userInfo.isNotEmpty || !RegExp(r'^[\x21-\x7e]+$').hasMatch(text)) continue;
    if (RegExp(r'^https?://([^/?#:]*)', caseSensitive: false).firstMatch(text)?[1]?.toLowerCase() != uri.host) continue;
    if (match.start > end) parts.add((text: message.substring(end, match.start), link: null));
    parts.add((text: text, link: uri));
    end = match.start + text.length;
  }
  if (end < message.length) parts.add((text: message.substring(end), link: null));
  return parts;
}

class LinkedText extends StatefulWidget {
  const LinkedText(this.text, {super.key});

  final String text;

  @override
  State<LinkedText> createState() => _LinkedTextState();
}

class _LinkedTextState extends State<LinkedText> {
  late final _parts = [
    for (final (:text, :link) in linkParts(widget.text))
      (text, link == null ? null : (TapGestureRecognizer()..onTap = () => context.session.openLink(link))),
  ];

  @override
  void dispose() {
    for (final (_, tap) in _parts) {
      tap?.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Text.rich(
        // People write in any language, whichever one the page is in.
        textDirection: Bidi.detectRtlDirectionality(widget.text) ? TextDirection.rtl : TextDirection.ltr,
        TextSpan(children: [
          for (final (text, tap) in _parts)
            TextSpan(
              text: text, recognizer: tap,
              style: tap == null ? null : context.font(17, weight: 650, color: Brand.blue).copyWith(decoration: TextDecoration.underline, decorationColor: Brand.blue)),
        ]),
      );
}

class StarPicker extends StatelessWidget {
  const StarPicker({super.key, required this.value, required this.onPicked});

  final int? value;
  final ValueChanged<int>? onPicked;

  @override
  Widget build(BuildContext context) => Row(mainAxisSize: MainAxisSize.min, children: [
        for (var stars = 1; stars <= 5; stars++)
          IconButton(
            tooltip: context.texts.stars(stars), isSelected: value == stars, padding: const EdgeInsets.all(4), constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
            onPressed: onPicked == null ? null : () => onPicked!(stars),
            icon: Icon(stars <= (value ?? 0) ? Icons.star : Icons.star_border, size: 36, color: stars <= (value ?? 0) ? Brand.sunShade : Brand.ink),
          ),
      ]);
}
