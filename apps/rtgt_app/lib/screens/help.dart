import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../booking.dart';
import '../fields.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../widgets.dart';
import 'trips.dart';

Map<String, String> _topics(Texts texts) => {
      'General': texts.topicGeneral, 'TravelWithin24Hours': texts.topicSoon, 'PaymentBookingMismatch': texts.topicPayment,
      'SupplierCancellationOrRelocation': texts.topicCancelled, 'TravellerSafety': texts.topicSafety, 'AccountOrOther': texts.topicAccount,
    };
String _status(Texts texts, String status) => switch (status) {
      'Closed' => texts.requestClosed, 'WaitingOnCustomer' => texts.requestAnswered, _ => texts.requestOpen,
    };

class HelpPage extends StatelessWidget {
  const HelpPage({super.key});

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Loaded(load: context.session.api.helpRequests, builder: (context, requests, _) {
      final button = SunButton(label: texts.newRequest, icon: Icons.add, onPressed: () => context.go('/help/new'));
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        PageTitle(texts.yourRequests, action: requests.isEmpty ? null : button),
        if (requests.isEmpty) EmptyScene(scene: 'support', message: texts.noRequests, action: button),
        for (final request in requests)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: Panel(
              onTap: () => context.go('/help/${request.id}'),
              child: SizedBox(
                width: double.infinity,
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(_topics(texts)[request.category] ?? texts.topicGeneral, style: context.type.titleMedium),
                  Text('${_status(texts, request.status)} · ${dateText(context, request.updated.toLocal())}', style: context.font(16, color: Brand.muted)),
                ]),
              ),
            ),
          ),
      ]);
    });
  }
}

class _MessageField extends StatelessWidget {
  const _MessageField({required this.controller, required this.validator});

  final TextEditingController controller;
  final String? Function(String) validator;

  @override
  Widget build(BuildContext context) => Labelled(
        label: context.texts.message,
        child: TextFormField(
          controller: controller, minLines: 4, maxLines: 10, maxLength: 4000, textCapitalization: TextCapitalization.sentences,
          decoration: const InputDecoration(counterText: ''), validator: (value) => validator(value ?? '')),
      );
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
        child: Form(
          key: form,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
            ChoiceField<String>(label: texts.requestTopic, value: _topic, options: _topics(texts), onChanged: (value) => _topic = value),
            _MessageField(controller: _message, validator: notBlank), ErrorNote(error),
            SunButton(label: texts.send, onPressed: _send, isBusy: isBusy),
          ]),
        ),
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
      Loaded(load: () => context.session.api.helpRequest(id), builder: (context, request, reload) => _Thread(request, reload: reload)),
    ]);
  }
}

class _Thread extends StatefulWidget {
  const _Thread(this.request, {required this.reload});

  final HelpRequest request;
  final Future<void> Function() reload;

  @override
  State<_Thread> createState() => _ThreadState();
}

class _ThreadState extends State<_Thread> with Sending {
  final _message = TextEditingController();

  @override
  void dispose() {
    _message.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    if (!await send(() => context.session.api.addMessage(widget.request.id, _message.text.trim()))) return;
    _message.clear();
    await widget.reload();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final request = widget.request;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 760),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Heading(_topics(texts)[request.category] ?? texts.topicGeneral), const SizedBox(height: 6),
        Text(_status(texts, request.status), style: context.font(17, weight: 650, color: Brand.muted)), const SizedBox(height: 20),
        for (final message in request.messages.where((message) => !message.isFromSystem))
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: Panel(
              color: message.isOurs ? Brand.skyLight : Brand.white,
              child: SizedBox(
                width: double.infinity,
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${message.isOurs ? texts.ourTeam : texts.you} · ${dateText(context, message.at.toLocal())}', style: context.font(15, color: Brand.muted)),
                  const SizedBox(height: 4), SelectionArea(child: Text(message.body)),
                ]),
              ),
            ),
          ),
        const SizedBox(height: 16),
        Form(
          key: form,
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
            _MessageField(controller: _message, validator: notBlank), ErrorNote(error), SunButton(label: texts.send, onPressed: _send, isBusy: isBusy),
          ]),
        ),
      ]),
    );
  }
}
