import 'dart:async';

import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../api.dart';
import '../booking.dart';
import '../fields.dart';
import '../rewards.dart';
import '../session.dart';
import '../theme.dart';
import '../widgets.dart';
import 'my_esims.dart';
import 'trips.dart';

class AccountPage extends StatefulWidget {
  const AccountPage({super.key});

  @override
  State<AccountPage> createState() => _AccountPageState();
}

class _AccountPageState extends State<AccountPage> with Sending {
  /// What went wrong was about closing the account, and is said beside that button.
  bool _isClosing = false;

  Future<void> _close() => send(() async {
        _isClosing = true;
        final texts = context.texts;
        final session = context.session;
        var isSure = await confirm(context, title: texts.closeAccountQuestion, detail: texts.closeAccountDetail, action: texts.closeAccount);
        LostPoints? lost;
        // Each question may have stood there for a while.
        while (isSure && await session.isSamePerson() && mounted) {
          // Asked again whenever the number is another one.
          lost = await session.closeAccount(pointsLost: lost?.points);
          if (lost == null || !mounted) return;
          final points = pointsText(context, lost.points);
          final warning = switch (lost.value) { null => texts.losePoints(points), final value => texts.losePointsWorth(points, moneyText(context, value)) };
          isSure = await confirm(context, title: texts.closeAccountQuestion, warning: warning, action: texts.losePointsAction);
        }
      });

  Future<void> _signOut() => send(() {
        _isClosing = false;
        return context.session.signOut();
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final session = context.session;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      PageTitle(texts.account),
      if (!_isClosing) ErrorNote(error),
      Panel(
        child: SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
            Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Text(texts.email, style: context.type.titleSmall), Text(session.email)]),
            OutlinedButton(onPressed: isBusy ? null : _signOut, child: Text(texts.signOut)),
          ]),
        ),
      ),
      const SizedBox(height: 16), const _ContactPanel(), if (session.rewardsEnabled) const _PointsPanel(), if (!session.esimsEnabled) const MyEsimsLink(), const _CouponsPanel(), const SizedBox(height: 16),
      Panel(
        color: session.hasTwoStep ? Brand.white : Brand.skyPale,
        child: SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
            Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Heading(texts.twoStep, style: context.type.titleLarge), const SizedBox(height: 4), Text(session.hasTwoStep ? texts.on : texts.off),
            ]),
            if (session.hasTwoStep)
              OutlinedButton(onPressed: () => _open(const _StopTwoStepDialog()), child: Text(texts.turnOff))
            else
              SunButton(label: texts.turnOn, onPressed: () => _open(const _StartTwoStepDialog())),
          ]),
        ),
      ),
      const SizedBox(height: 16),
      Panel(
        child: SizedBox(
          width: double.infinity,
          child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
            Heading(texts.language, style: context.type.titleLarge), const LanguageMenu(),
          ]),
        ),
      ),
      const SizedBox(height: 32),
      TextButton(onPressed: () => showLicensePage(context: context, applicationName: 'Ready To Go Travel'), child: Text(texts.licences)),
      if (_isClosing && error != null) ...[const SizedBox(height: 8), ErrorNote(error)],
      TextButton(
        style: TextButton.styleFrom(foregroundColor: Brand.error), onPressed: isBusy ? null : _close, child: Text(texts.closeAccount)),
    ]);
  }

  /// Dialogs open above the page's own scope, so they are handed the session.
  Future<void> _open(Widget dialog) {
    final session = context.session;
    return showDialog<void>(context: context, barrierDismissible: false, builder: (_) => SessionScope(session: session, child: dialog));
  }
}

/// What checkout fills in. Every part can be left empty.
class _ContactPanel extends StatefulWidget {
  const _ContactPanel();

  @override
  State<_ContactPanel> createState() => _ContactPanelState();
}

class _ContactPanelState extends State<_ContactPanel> with Sending {
  final _given = TextEditingController();
  final _family = TextEditingController();
  final _dialCode = TextEditingController();
  final _phone = TextEditingController();
  bool _isFilled = false;

  void _fill(Contact contact) {
    _given.text = contact.givenName;
    _family.text = contact.familyName;
    _dialCode.text = contact.dialCode;
    _phone.text = contact.phone;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_isFilled) _fill(context.session.contact);
    _isFilled = true;
  }

  @override
  void dispose() {
    for (final field in [_given, _family, _dialCode, _phone]) {
      field.dispose();
    }
    super.dispose();
  }

  Future<void> _save(Contact contact) async {
    final session = context.session;
    if (!await send(() => session.saveContact(contact)) || !mounted) return;
    _fill(session.contact);
    context.say(context.texts.saved);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Panel(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
        Heading(texts.contactDetails, style: context.type.titleLarge),
        FieldRow([
          LabelledField(label: texts.givenNames, controller: _given, maxLength: 100, capitalise: true, autofill: const [AutofillHints.givenName]),
          LabelledField(label: texts.familyName, controller: _family, maxLength: 100, capitalise: true, autofill: const [AutofillHints.familyName]),
        ]),
        FieldRow([
          LabelledField(label: texts.phoneCountryCode, controller: _dialCode, keyboard: TextInputType.phone, maxLength: 5),
          Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: [
            LabelledField(label: texts.phoneNumber, controller: _phone, keyboard: TextInputType.phone, maxLength: 20),
            if (error != null) ErrorNote(error),
            Wrap(spacing: 12, runSpacing: 12, children: [
              SunButton(
                label: texts.save, isBusy: isBusy,
                onPressed: () => _save(Contact.typed(givenName: _given.text, familyName: _family.text, dialCode: _dialCode.text, phone: _phone.text))),
              if (!context.session.contact.isEmpty)
                OutlinedButton(
                  style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)), onPressed: isBusy ? null : () => _save(const Contact()), child: Text(texts.clear)),
            ]),
          ]),
        ]),
      ]),
    );
  }
}

/// The points somebody has, and a way to join or to be paid out while there is one.
class _PointsPanel extends StatefulWidget {
  const _PointsPanel();

  @override
  State<_PointsPanel> createState() => _PointsPanelState();
}

class _PointsPanelState extends State<_PointsPanel> {
  bool _isAsked = false;
  Rewards? _rewards;
  bool _canAskForPayout = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_isAsked) unawaited(_find());
    _isAsked = true;
  }

  /// The way to the points stays when this fails, and their own page says what went wrong.
  Future<void> _find() async {
    try {
      final api = context.session.api;
      final found = await api.rewards();
      if (!mounted) return;
      setState(() => _rewards = found);
      if (!found.showsBalance) return;
      final payouts = await api.payouts();
      if (mounted) setState(() => _canAskForPayout = payouts.open == null && payouts.channels.isNotEmpty);
    } on ApiFailure {
      return;
    }
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final rewards = _rewards;
    final canJoin = rewards != null && rewards.canJoin;
    void open() => context.go('/rewards');
    final panel = Panel(
      onTap: canJoin ? null : open,
      child: SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 12, children: [
          Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Heading(texts.points, style: context.type.titleLarge),
            if (rewards != null && rewards.showsBalance) ...[
              const SizedBox(height: 4), Text(pointsText(context, rewards.available), style: context.type.titleMedium),
              if (rewards.worth case final worth?) Text(moneyText(context, worth)),
            ],
          ]),
          if (canJoin || _canAskForPayout)
            Wrap(spacing: 12, runSpacing: 12, children: [
              if (_canAskForPayout) SunButton(label: texts.getPaidOut, onPressed: () => context.go('/rewards/payout')),
              if (canJoin) SunButton(label: texts.joinPoints, onPressed: open),
            ]),
        ]),
      ),
    );
    return Padding(padding: const EdgeInsets.only(top: 16), child: canJoin ? panel : Semantics(container: true, button: true, child: panel));
  }
}

/// Takes no room unless the customer has coupons.
class _CouponsPanel extends StatefulWidget {
  const _CouponsPanel();

  @override
  State<_CouponsPanel> createState() => _CouponsPanelState();
}

class _CouponsPanelState extends State<_CouponsPanel> {
  bool _isAsked = false;
  List<Coupon> _coupons = const [];

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_isAsked) unawaited(_find());
    _isAsked = true;
  }

  /// The account stands without these, so a failure is not shown.
  Future<void> _find() async {
    try {
      final found = await context.session.api.coupons();
      if (mounted) setState(() => _coupons = found);
    } on ApiFailure {
      return;
    }
  }

  @override
  Widget build(BuildContext context) => _coupons.isEmpty
      ? const SizedBox.shrink()
      : Padding(
          padding: const EdgeInsets.only(top: 16),
          child: Panel(
            child: SizedBox(
              width: double.infinity,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Heading(context.texts.coupons, style: context.type.titleLarge),
                for (final (index, coupon) in _coupons.indexed) ...[
                  if (index == 0) const SizedBox(height: 12) else const Padding(padding: EdgeInsets.symmetric(vertical: 14), child: Divider()),
                  _CouponView(coupon),
                ],
              ]),
            ),
          ),
        );
}

class _CouponView extends StatelessWidget {
  const _CouponView(this.coupon);

  final Coupon coupon;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Coupon(:code, :percentage, :most, :minimumSpend, :lastDay, :terms) = coupon;
    final amount = moneyText(context, most, isShort: true);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(percentage == null ? texts.couponAmount(amount) : texts.couponPercentage(percentText(context, percentage), amount), style: context.type.titleMedium),
      Wrap(crossAxisAlignment: WrapCrossAlignment.center, spacing: 4, children: [
        SelectionArea(child: Text(code, textDirection: TextDirection.ltr, style: context.font(17, weight: 650))),
        TextButton(onPressed: () => _copy(context, code), child: Text(texts.copy, semanticsLabel: '${texts.copy} $code')),
      ]),
      if (minimumSpend.amount > 0) Text(texts.couponMinimum(moneyText(context, minimumSpend, isShort: true))),
      Text(texts.couponLastDay(dateText(context, lastDay))),
      Text(ownDirection(context, terms), style: context.font(16, color: Brand.muted)),
    ]);
  }
}

Future<void> _copy(BuildContext context, String text) async {
  await Clipboard.setData(ClipboardData(text: text));
  if (context.mounted) context.say(context.texts.copied);
}

class _StopTwoStepDialog extends StatefulWidget {
  const _StopTwoStepDialog();

  @override
  State<_StopTwoStepDialog> createState() => _StopTwoStepDialogState();
}

class _StopTwoStepDialogState extends State<_StopTwoStepDialog> with Sending {
  final _password = TextEditingController();

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  Future<void> _stop() async {
    if (await send(() => context.session.stopTwoStep(_password.text)) && mounted) Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) => Form(
        key: form,
        child: FormDialog(
          title: context.texts.twoStep, action: context.texts.turnOff, onSend: _stop, isBusy: isBusy, error: error,
          children: [PasswordField(label: context.texts.confirmPassword, controller: _password, autofocus: true, onSubmitted: _stop)],
        ),
      );
}

class _StartTwoStepDialog extends StatefulWidget {
  const _StartTwoStepDialog();

  @override
  State<_StartTwoStepDialog> createState() => _StartTwoStepDialogState();
}

class _StartTwoStepDialogState extends State<_StartTwoStepDialog> with Sending {
  final _password = TextEditingController();
  final _code = TextEditingController();
  TwoStepSetup? _setup;

  @override
  void dispose() {
    _password.dispose();
    _code.dispose();
    super.dispose();
  }

  Future<void> _begin() async {
    TwoStepSetup? setup;
    if (await send(() async => setup = await context.session.startTwoStep(_password.text)) && mounted) setState(() => _setup = setup);
  }

  Future<void> _finish() async {
    if (await send(() => context.session.finishTwoStep(_code.text.replaceAll(' ', ''))) && mounted) Navigator.pop(context);
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final setup = _setup;
    return Form(
      key: form,
      child: setup == null
          ? FormDialog(title: texts.twoStep, action: texts.continueLabel, onSend: _begin, isBusy: isBusy, error: error, children: [
              PasswordField(label: texts.confirmPassword, controller: _password, autofocus: true, onSubmitted: _begin),
            ])
          : FormDialog(title: texts.twoStep, action: texts.turnOn, onSend: _finish, isBusy: isBusy, error: error, children: [
              Text(texts.scanCode),
              Center(child: ExcludeSemantics(child: QrImageView(data: setup.address, size: 200, padding: EdgeInsets.zero))),
              Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(texts.setupKey, style: context.type.titleSmall),
                Row(children: [
                  Expanded(child: SelectionArea(child: Text(setup.key, textDirection: TextDirection.ltr, style: context.font(16, weight: 650)))),
                  TextButton(onPressed: () => _copy(context, setup.key), child: Text(texts.copy, semanticsLabel: '${texts.copy} ${texts.setupKey}')),
                ]),
              ]),
              Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(texts.backupCodes, style: context.type.titleSmall), Text(texts.backupCodesKeep), const SizedBox(height: 8),
                Panel(
                  color: Brand.skyPale, padding: const EdgeInsets.all(14),
                  child: SizedBox(width: double.infinity, child: SelectionArea(child: Text(setup.backupCodes.join('\n'), textDirection: TextDirection.ltr, style: context.font(16, weight: 650)))),
                ),
                TextButton(
                  onPressed: () => _copy(context, setup.backupCodes.join('\n')), child: Text(texts.copy, semanticsLabel: '${texts.copy} ${texts.backupCodes}')),
              ]),
              LabelledField(label: texts.authenticatorCode, controller: _code, isCode: true, keyboard: TextInputType.number,
                  autofill: const [AutofillHints.oneTimeCode], validator: notBlank, onSubmitted: _finish),
            ]),
    );
  }
}
