import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../memberships.dart';
import '../theme.dart';
import '../preferences.dart';
import '../widgets.dart';
import 'trips.dart';

class TravellersPage extends StatelessWidget {
  const TravellersPage({super.key});

  @override
  Widget build(BuildContext context) {
    final api = context.session.api;
    final texts = context.texts;
    Future<(List<Traveller>, List<Membership>, List<Preferences>)> load() =>
        (api.travellers(), api.memberships(), api.preferences()).wait.onError<ParallelWaitError<dynamic, (AsyncError?, AsyncError?, AsyncError?)>>(
            (failure, _) => throw (failure.errors.$1 ?? failure.errors.$2 ?? failure.errors.$3)!.error);
    return Loaded(load: load, builder: (context, all, reload) {
      final (travellers, memberships, preferences) = all;
      Future<void> add() async {
        if (await showDialog<bool>(context: context, builder: (_) => NewTravellerDialog(api: api)) ?? false) await reload();
      }

      Future<void> remove(Traveller traveller) async {
        if (!await confirm(context, title: texts.removeTraveller(traveller.name), action: texts.remove)) return;
        try {
          await api.removeTraveller(traveller.id);
          await reload();
        } on ApiFailure catch (failure) {
          if (context.mounted) context.say(failureText(texts, failure));
        }
      }

      final button = SunButton(label: texts.addTraveller, icon: Icons.add, onPressed: add);
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        PageTitle(texts.travellers, action: travellers.isEmpty ? null : button),
        if (travellers.isEmpty) EmptyScene(scene: 'packing', message: texts.noTravellers, action: button),
        for (final traveller in travellers)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: Panel(
              padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Row(children: [
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(traveller.name, style: context.type.titleMedium),
                    if ([?traveller.relationship, if (traveller.isMinor) texts.under18] case final facts when facts.isNotEmpty)
                      Text(facts.join(' · '), style: context.font(16, color: Brand.muted)),
                  ]),
                ),
                TextButton(
                  onPressed: () => remove(traveller),
                  child: Text(texts.remove, semanticsLabel: '${texts.remove} ${traveller.name}'),
                ),
              ]), TravellerMemberships(traveller: traveller, all: memberships, onChanged: (_) => reload()),
              TravellerPreferences(
                traveller: traveller, saved: preferences.where((own) => own.travellerId == traveller.id).firstOrNull, onChanged: () => unawaited(reload()))]),
            ),
          ),
      ]);
    });
  }
}

class NewTravellerDialog extends StatefulWidget {
  const NewTravellerDialog({super.key, required this.api});

  final Api api;

  @override
  State<NewTravellerDialog> createState() => _NewTravellerDialogState();
}

class _NewTravellerDialogState extends State<NewTravellerDialog> with Sending {
  final _given = TextEditingController();
  final _family = TextEditingController();
  final _relationship = TextEditingController();
  bool _isMinor = false;
  bool _isGuardian = false;

  @override
  void dispose() {
    for (final field in [_given, _family, _relationship]) {
      field.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    if (_isMinor && !_isGuardian) return setState(() => error = context.texts.errorGuardian);
    final relationship = _relationship.text.trim();
    final isSaved = await send(() => widget.api.addTraveller(
        givenName: _given.text.trim(), familyName: _family.text.trim(), relationship: relationship.isEmpty ? null : relationship,
        isMinor: _isMinor, isGuardian: _isMinor && _isGuardian));
    if (isSaved && mounted) Navigator.pop(context, true);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(title: texts.addTraveller, action: texts.save, onSend: _save, isBusy: isBusy, error: error, children: [
        LabelledField(label: texts.givenNames, helper: texts.namesAsPassport, controller: _given, validator: notBlank, autofocus: true, maxLength: 100, capitalise: true),
        LabelledField(label: texts.familyName, controller: _family, validator: notBlank, maxLength: 100, capitalise: true),
        LabelledField(label: texts.optional(texts.relationship), controller: _relationship, maxLength: 60),
        Column(children: [
          TickRow(label: texts.under18, value: _isMinor, onChanged: (value) => setState(() => _isMinor = value)),
          if (_isMinor) TickRow(label: texts.guardianConfirm, value: _isGuardian, onChanged: (value) => setState(() => _isGuardian = value)),
        ]),
      ]),
    );
  }
}
