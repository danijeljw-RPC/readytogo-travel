import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../fields.dart';
import '../l10n/app_localizations.dart';
import '../rewards.dart';
import '../session.dart';
import '../widgets.dart';
import 'bookings.dart';
import 'rewards.dart';
import 'trips.dart';

/// Asks for points as money: the details, a review of them, and the code that confirms them.
/// What is typed here is kept in this page's memory only, and goes with it.
class PayoutPage extends StatelessWidget {
  const PayoutPage({super.key});

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        BackLink(context.texts.points, () => context.go('/rewards')), const SizedBox(height: 12),
        PageTitle(context.texts.getPaidOut),
        Loaded(load: () => _read(context.session), builder: (_, standing, reload) => _Payout(standing!, reload)),
      ]);
}

typedef _Standing = ({String customerId, Rewards rewards, Payouts payouts});

/// Null when somebody else has signed in. The page is gone by then.
Future<_Standing?> _read(Session session) async {
  if (!await session.isSamePerson()) return null;
  return (customerId: session.customerId!, rewards: await session.api.rewards(), payouts: await session.api.payouts());
}

enum _Step { details, review, code }

class _Payout extends StatefulWidget {
  const _Payout(this.standing, this.reload);

  /// As it was when the page opened.
  final _Standing standing;
  final Future<void> Function() reload;

  @override
  State<_Payout> createState() => _PayoutState();
}

class _PayoutState extends State<_Payout> with Sending {
  late Rewards _rewards = widget.standing.rewards;
  late List<PayoutChannel> _channels = widget.standing.payouts.channels;

  /// The payout that was asked for, or that was under way already.
  late Payout? _payout = widget.standing.payouts.open;

  _Step _step = _Step.details;
  late String? _channel = _channels.length == 1 ? _channels.single.name : null;
  final _points = TextEditingController();
  final _name = TextEditingController();
  final _account = TextEditingController();
  final _code = TextEditingController();
  final _channelFocus = FocusNode();
  final _pointsFocus = FocusNode();
  final _nameFocus = FocusNode();
  final _accountFocus = FocusNode();
  final _codeFocus = FocusNode();
  final _heading = FocusNode();

  /// What is on screen after the first step, and what is sent.
  PayoutDetails? _details;
  PayoutSums? _sums;

  @visibleForTesting
  PayoutDetails? get reviewed => _details;

  /// Belongs to [_details], however often they are sent.
  String _key = '';
  bool _isAccepted = false;

  /// What changed since the customer last saw this step.
  String? _notice;

  /// The box whose contents the API refused, and why.
  ({FocusNode box, String message})? _refusal;

  @override
  void dispose() {
    for (final field in [_points, _name, _account, _code]) {
      field.dispose();
    }
    for (final focus in [_channelFocus, _pointsFocus, _nameFocus, _accountFocus, _codeFocus, _heading]) {
      focus.dispose();
    }
    super.dispose();
  }

  void _forget() {
    for (final field in [_points, _name, _account, _code]) {
      field.clear();
    }
    _channel = _details = _sums = null;
    _step = _Step.details;
    _isAccepted = false;
    _notice = _refusal = null;
  }

  void _focus(FocusNode node) => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        node.requestFocus();
        if (node.context case final context?) Scrollable.ensureVisible(context);
      });

  PayoutChannel? _find(String? name) => _channels.where((open) => open.name == name).firstOrNull;
  PayoutChannel? get _open => _find(_channel);

  String? _refusalOf(FocusNode box) => _refusal?.box == box ? _refusal!.message : null;

  String? _channelProblem() => _open == null ? _refusalOf(_channelFocus) ?? context.texts.errorRequired : null;

  String? _pointsProblem(String text) {
    final texts = context.texts;
    if (text.trim().isEmpty) return texts.errorRequired;
    final points = readPoints(text);
    if (points == null) return texts.errorWholeNumber;
    return (_open == null ? null : _misfit(points, _open!)) ?? _refusalOf(_pointsFocus);
  }

  /// Why these points cannot be paid out this way, by the figures as they are now.
  String? _misfit(int points, PayoutChannel open) {
    final texts = context.texts;
    if (points < open.minimum) return texts.errorPayoutFewest(pointsText(context, open.minimum));
    if (points > _rewards.available) return texts.errorPayoutMost;
    return PayoutSums.of(points, _rewards.pointsPerAud!, open.fee).amount.amount <= 0 ? texts.errorPayoutAmount : null;
  }

  String? _nameProblem(String text) => notBlank(text) ?? (readRecipientName(text) == null ? context.texts.errorName : null);

  String? _accountProblem(String text) {
    final texts = context.texts;
    if (notBlank(text) case final problem?) return problem;
    if (_channel == null || readRecipientAccount(_channel!, text) != null) return _refusalOf(_accountFocus);
    return switch (_channel) { 'Wise' => texts.errorWise, 'Revolut' => texts.errorRevolut, _ => texts.errorEmail };
  }

  String? _codeProblem(String text) => notBlank(text) ?? (readPayoutCode(text) == null ? context.texts.errorCode : _refusalOf(_codeFocus));

  /// Says at each box what is wrong with it, and goes to the first. False when nothing is.
  bool _hasProblem() {
    form.currentState!.validate();
    final problems = _step == _Step.code
        ? [(_codeFocus, _codeProblem(_code.text))]
        : [
            (_channelFocus, _channelProblem()), (_pointsFocus, _pointsProblem(_points.text)),
            (_nameFocus, _nameProblem(_name.text)), (_accountFocus, _accountProblem(_account.text)),
          ];
    final first = problems.where((box) => box.$2 != null).firstOrNull;
    if (first != null) _focus(first.$1);
    return first != null;
  }

  /// Whether the step on screen can be sent. What the API refused before may be right now.
  bool _isReady() {
    if (isBusy) return false;
    _refusal = null;
    return !_hasProblem();
  }

  Future<void> _review() async {
    if (!_isReady()) return;
    final open = _open!;
    final details = (
      customerId: widget.standing.customerId, channel: open.name, points: readPoints(_points.text)!, termsVersion: _rewards.terms!.version,
      name: readRecipientName(_name.text)!, account: readRecipientAccount(open.name, _account.text)!,
    );
    await send(() async {
      if (!await context.session.isSamePerson() || !mounted) return;
      setState(() => _show(details, open));
    });
  }

  void _show(PayoutDetails details, PayoutChannel open) {
    if (details != _details) _key = Api.newKey();
    _details = details;
    _sums = PayoutSums.of(details.points, _rewards.pointsPerAud!, open.fee);
    _step = _Step.review;
    _isAccepted = false;
    _notice = null;
    _focus(_heading);
  }

  Future<void> _sendCode() async {
    final isAgain = _step == _Step.code;
    await send(() async {
      final session = context.session;
      if (!await session.isSamePerson() || !mounted) return;
      final PayoutSums sums;
      try {
        sums = await session.api.sendPayoutCode(_details!);
      } on ApiFailure catch (failure) {
        if (!mounted) return;
        if (failure.status == 429) throw const ApiFailure(429, 'too_many_codes');
        if (failure.status >= 400 && failure.status < 500) return await _refused(failure);
        // The code before may have stopped working, and another may be on its way for an amount that is not on screen.
        if (isAgain) _goBack(_Step.review);
        rethrow;
      }
      if (!mounted) return;
      setState(() {
        _notice = sums.isSame(_sums!) ? null : context.texts.payoutChanged;
        _sums = sums;
        _step = _Step.code;
        _code.clear();
      });
      _focus(_heading);
      if (isAgain) context.say(context.texts.newCodeSent);
    }, checksForm: false);
  }

  Future<void> _confirm() async {
    if (!_isReady()) return;
    final code = readPayoutCode(_code.text)!;
    await send(() async {
      final session = context.session;
      if (!await session.isSamePerson() || !mounted) return;
      try {
        final payout = await session.api.requestPayout(_details!, code, _key);
        if (mounted) setState(() => _end(payout));
      } on ApiFailure catch (failure) {
        if (mounted) await _refused(failure);
      }
    });
  }

  void _end(Payout payout) {
    _forget();
    _payout = payout;
    _focus(_heading);
  }

  /// Goes to the step that a refusal is about, with the figures as they are now. Fails when it is about none.
  Future<void> _refused(ApiFailure failure) async {
    final message = failureText(context.texts, failure);
    switch (failure.code) {
      case 'payout_other_customer':
        setState(_forget);
        // When nobody can tell who is signed in, this page goes, with the points of whoever it was.
        await widget.reload();
        throw failure;
      case 'payout_code_wrong' || 'payout_code_expired':
        _refuse(_codeFocus, message);
        _hasProblem();
      case 'payout_changed' || 'rewards_terms_changed':
        setState(() { _step = _Step.review; _isAccepted = false; _notice = message; });
        _focus(_heading);
        await _readAgain();
        if (!mounted || _payout != null || !_canAsk) return;
        // By what was reviewed, and not by what the boxes hold.
        final details = _details!;
        final open = _find(details.channel);
        if (open == null) return setState(_leaveChannel);
        if (_misfit(details.points, open) case final problem?) {
          setState(() { _step = _Step.details; _refuse(_pointsFocus, problem); });
          return _pointOut();
        }
        setState(() {
          _show((
            customerId: details.customerId, channel: details.channel, points: details.points, termsVersion: _rewards.terms!.version, name: details.name, account: details.account,
          ), open);
          _notice = message;
        });
      case 'payout_channel_closed':
        setState(_leaveChannel);
        await _returnTo(_channelFocus, message);
      case 'payout_points_invalid' || 'payout_points_too_few' || 'payout_points_too_many' || 'payout_amount_too_small':
        await _returnTo(_pointsFocus, message);
      case 'payout_recipient_invalid':
        await _returnTo(_accountFocus, message);
      case 'payouts_off':
        setState(() { _forget(); _channels = const []; });
        _focus(_heading);
      case 'payout_open' || 'idempotency_conflict':
        try {
          await _readAgain();
        } on ApiFailure {
          // The first reason says more.
          throw failure;
        }
        if (mounted && _payout == null) throw failure;
      default:
        throw failure;
    }
  }

  void _refuse(FocusNode box, String message) => _refusal = (box: box, message: message);

  /// An account belongs to its channel.
  void _leaveChannel() {
    _channel = null;
    _account.clear();
    _step = _Step.details;
    _refuse(_channelFocus, context.texts.errorPayoutChannel);
    _pointOut();
  }

  void _pointOut() => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && form.currentState != null) _hasProblem();
      });

  /// Shows the details again, with the reason at the box that was refused.
  Future<void> _returnTo(FocusNode box, String message) async {
    setState(() { _step = _Step.details; _refuse(box, message); });
    try {
      await _readAgain();
    } finally {
      _pointOut();
    }
  }

  /// Reads the points, the terms and the channels as they are now. A payout that is under way takes the place of this one.
  Future<void> _readAgain() async {
    final latest = await _read(context.session);
    if (latest == null || !mounted) return;
    setState(() {
      _rewards = latest.rewards;
      _channels = latest.payouts.channels;
      if (latest.payouts.open case final open?) {
        _end(open);
        _notice = context.texts.errorPayoutOpen;
      } else if (!_canAsk) {
        _forget();
        _focus(_heading);
      } else if (_channel != null && _open == null) {
        _leaveChannel();
      }
    });
  }

  bool get _canAsk => _channels.isNotEmpty && _rewards.terms != null && _rewards.pointsPerAud != null;

  void _goBack(_Step step) => setState(() {
        _step = step;
        _code.clear();
        error = _notice = null;
        _focus(_heading);
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    if (_payout case final payout?) {
      return _Page([
        Landing(_heading, child: Heading(texts.payouts, style: context.type.titleLarge)),
        if (_notice != null) ErrorNote(_notice),
        Panel(child: PayoutView(payout)),
      ]);
    }
    if (!_canAsk) return _Page([Landing(_heading, child: Heading(texts.payouts, style: context.type.titleLarge)), ErrorNote(texts.errorPayoutsOff)]);
    return switch (_step) { _Step.details => _form(context), _Step.review => _summary(context), _Step.code => _codeForm(context) };
  }

  Widget _form(BuildContext context) {
    final texts = context.texts;
    final open = _open;
    final points = LabelledField(label: texts.points, controller: _points, focus: _pointsFocus, isPrivate: true, isEnabled: !isBusy, validator: _pointsProblem, keyboard: TextInputType.number, textDirection: TextDirection.ltr);
    final all = OutlinedButton(
      style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)),
      onPressed: isBusy || _rewards.available < 1 ? null : () => _points.text = '${_rewards.available}',
      child: Text(texts.allPoints, semanticsLabel: '${texts.allPoints}, ${pointsText(context, _rewards.available)}'));
    return Form(
      key: form,
      child: _Page([
        Landing(_heading, child: AmountRow(texts.pointsAvailable, pointsText(context, _rewards.available), isMain: true)),
        ChoiceField<String>(
          label: texts.payoutChannel, value: _channel, options: {for (final channel in _channels) channel.name: channel.name}, focus: _channelFocus, error: _refusalOf(_channelFocus), isEnabled: !isBusy,
          onChanged: (value) => setState(() {
                // An account belongs to its channel.
                if (_channel != null && _channel != value) _account.clear();
                _channel = value;
              })),
        if (open != null)
          Column(spacing: 4, children: [
            AmountRow(texts.payoutMinimum, pointsText(context, open.minimum)), AmountRow(texts.payoutFee, moneyText(context, open.fee)),
          ]),
        Wrap(spacing: 12, runSpacing: 12, crossAxisAlignment: WrapCrossAlignment.end, children: [ConstrainedBox(constraints: const BoxConstraints(maxWidth: 220), child: points), all, _amountFor(open)]),
        LabelledField(label: texts.recipientName, controller: _name, focus: _nameFocus, isPrivate: true, isEnabled: !isBusy, validator: _nameProblem, capitalise: true),
        LabelledField(
          label: switch (_channel) { 'Wise' => texts.accountWise, 'Revolut' => texts.accountRevolut, _ => texts.accountPayPal },
          controller: _account, focus: _accountFocus, isPrivate: true, isEnabled: !isBusy, validator: _accountProblem, textDirection: TextDirection.ltr,
          keyboard: _channel == 'Revolut' ? TextInputType.text : TextInputType.emailAddress, onSubmitted: _review),
        if (error != null) ErrorNote(error),
        SunButton(label: texts.continueLabel, onPressed: _review, isBusy: isBusy),
      ]),
    );
  }

  /// What the points typed so far pay out, after the fee. Only for points that can be paid out.
  Widget _amountFor(PayoutChannel? open) => ListenableBuilder(
        listenable: _points,
        builder: (context, _) {
          final points = readPoints(_points.text);
          final isPayable = open != null && points != null && _misfit(points, open) == null;
          return MergeSemantics(
            key: const ValueKey('payout-amount'),
            child: Semantics(
              liveRegion: true,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                Text(context.texts.payoutAmount, style: context.type.titleSmall), const SizedBox(height: 6),
                Container(
                  constraints: const BoxConstraints(minHeight: 54), alignment: AlignmentDirectional.centerStart, width: 150,
                  child: Text(isPayable ? moneyText(context, PayoutSums.of(points, _rewards.pointsPerAud!, open.fee).amount) : '–', style: context.type.titleLarge)),
              ]),
            ),
          );
        },
      );

  Widget _facts(BuildContext context) {
    final texts = context.texts;
    final details = _details!;
    final sums = _sums!;
    return Panel(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
        Fact(texts.payoutChannel, [details.channel]), Fact(texts.recipientName, [details.name]), Fact(_accountLabel(texts, details), [details.account]),
        const Padding(padding: EdgeInsets.symmetric(vertical: 8), child: Divider()),
        AmountRow(texts.points, pointsText(context, details.points)), AmountRow(texts.pointsValue, moneyText(context, sums.value)),
        AmountRow(texts.payoutFee, moneyText(context, sums.fee)), AmountRow(texts.payoutAmount, moneyText(context, sums.amount), isMain: true),
      ]),
    );
  }

  static String _accountLabel(Texts texts, PayoutDetails details) => switch (details.account[0]) {
        '@' => texts.recipientTag, '+' => texts.phoneNumber, _ => texts.email,
      };

  Widget _summary(BuildContext context) {
    final texts = context.texts;
    final (:version, :body) = _rewards.terms!;
    return _Page([
      Landing(_heading, child: Heading(texts.reviewPayout, style: context.type.headlineSmall)),
      if (_notice != null) ErrorNote(_notice),
      _facts(context), PointsTerms(body, version: version),
      TickRow(
        label: texts.acceptTerms, value: _isAccepted,
        onChanged: (value) {
          if (!isBusy) setState(() => _isAccepted = value);
        }),
      if (error != null) ErrorNote(error),
      Wrap(spacing: 12, runSpacing: 12, children: [
        SunButton(label: texts.sendCode, onPressed: _isAccepted ? _sendCode : null, isBusy: isBusy), _back(_Step.details),
      ]),
    ]);
  }

  Widget _codeForm(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: _Page([
        Landing(_heading, child: Heading(texts.checkEmail, style: context.type.headlineSmall)),
        if (_notice != null) ErrorNote(_notice),
        _facts(context),
        LabelledField(
          // What was wrong with the last code goes with it.
          key: ObjectKey(_sums), label: texts.code, controller: _code, focus: _codeFocus, isPrivate: true, isCode: true, keyboard: TextInputType.number, autofill: const [AutofillHints.oneTimeCode],
          validator: _codeProblem, textDirection: TextDirection.ltr, onSubmitted: _confirm),
        if (error != null) ErrorNote(error),
        Wrap(spacing: 12, runSpacing: 12, children: [SunButton(label: texts.confirmPayout, onPressed: _confirm, isBusy: isBusy), _back(_Step.review)]),
        TextButton(onPressed: isBusy ? null : _sendCode, child: Text(texts.sendAgain)),
      ]),
    );
  }

  Widget _back(_Step step) => OutlinedButton(
        style: OutlinedButton.styleFrom(minimumSize: const Size(48, 54)), onPressed: isBusy ? null : () => _goBack(step), child: Text(context.texts.back));
}

class _Page extends StatelessWidget {
  const _Page(this.children);

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 760),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 18, children: children),
      );
}
