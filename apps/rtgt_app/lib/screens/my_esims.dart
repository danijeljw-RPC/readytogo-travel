import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../api.dart';
import '../esims.dart';
import '../rewards.dart';
import '../theme.dart';
import '../widgets.dart';
import 'esim_checkout.dart';
import 'esims.dart';
import 'sign_in.dart';
import 'trips.dart';

/// Where a link to somebody else's eSIM leads. What opens it comes after #.
const claimPath = '/esims/claim';

/// Where more data is bought for an eSIM.
String topUpsPath(String id) => '$myEsimsPath/$id/top-ups';

/// Every eSIM that the customer has paid for.
class MyEsimsPage extends StatelessWidget {
  const MyEsimsPage({super.key});

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (context.session.esimsEnabled) ...esimHeader(context, null) else PageTitle(texts.myEsims),
      Loaded(
        load: context.session.api.myEsims,
        builder: (context, esims, _) => esims.isEmpty
            ? EmptyScene(
                scene: 'empty', message: texts.noEsimsYet,
                action: context.session.esimsEnabled ? SunButton(label: texts.findMyPlan, onPressed: () => context.go(EsimSection.plan.address)) : null)
            : Column(spacing: 12, children: [for (final esim in esims) _EsimRow(esim)]),
      ),
    ]);
  }
}

class _EsimRow extends StatelessWidget {
  const _EsimRow(this.esim);

  final MyEsim esim;

  @override
  Widget build(BuildContext context) {
    final MyEsim(:id, :unit, :standing, :claim) = esim;
    return Panel(
      onTap: () => context.go('$myEsimsPath/$id'),
      child: SizedBox(
        width: double.infinity,
        child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 10, children: [
          Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(asWritten(context, unit.plan.name), style: context.type.titleLarge),
            Text(_deviceAndDates(context, unit)),
            if (claim != null) Text(context.texts.sentToTraveller(asWritten(context, claim.email)), style: context.font(16, color: Brand.muted)),
          ]),
          _StateTag(standing),
        ]),
      ),
    );
  }
}

String _deviceAndDates(BuildContext context, EsimUnit unit) =>
    [context.texts.deviceNumber(unit.device), if (unit.from != null) ownDirection(context, tripDates(context, unit.from, unit.to))].join(' · ');

class _StateTag extends StatelessWidget {
  const _StateTag(this.standing, {this.isTopUp = false});

  final EsimStanding standing;
  final bool isTopUp;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return switch (standing.state) {
      EsimState.preparing => Tag.caution(texts.esimPreparing, icon: Icons.hourglass_empty),
      EsimState.failed => Tag.caution(texts.esimNotDelivered, icon: Icons.error_outline),
      EsimState.refunded => Tag.caution(texts.esimRefunded, icon: Icons.undo),
      // The next plan starts by itself.
      EsimState.ready when isTopUp => Tag.good(texts.topUpAdded, icon: Icons.check),
      EsimState.ready => Tag.good(texts.esimReady, icon: Icons.download),
      EsimState.installed => Tag.good(texts.esimInstalled, icon: Icons.check),
      EsimState.active => Tag.good(texts.esimActive, icon: Icons.signal_cellular_alt),
      EsimState.used => Tag.caution(texts.esimUsed, icon: Icons.data_usage),
      EsimState.expired => Tag.caution(texts.esimExpired, icon: Icons.event_busy),
      EsimState.unusable => Tag.caution(texts.esimUnusable, icon: Icons.block),
    };
  }
}

/// One of them: how it stands, how to install it, and who has it.
class MyEsimPage extends StatelessWidget {
  const MyEsimPage(this.id, {super.key});

  final String id;

  @override
  Widget build(BuildContext context) => Loaded(load: () => context.session.api.myEsim(id), builder: (context, esim, _) => _MyEsim(esim));
}

class _MyEsim extends StatefulWidget {
  const _MyEsim(this.esim);

  final MyEsim esim;

  @override
  State<_MyEsim> createState() => _MyEsimState();
}

class _MyEsimState extends State<_MyEsim> with Sending, _LooksAgain {
  late MyEsim _esim = widget.esim;
  EsimInstallation? _installation;

  @override
  void didUpdateWidget(_MyEsim old) {
    super.didUpdateWidget(old);
    // The page is built again with what it had at first when the language changes. That may be older than what was learnt since.
    if (!identical(old.esim, widget.esim)) _esim = widget.esim;
  }

  @override
  Future<void> look() async {
    final esim = await context.session.api.myEsim(_esim.id);
    if (mounted) setState(() => _esim = esim);
  }

  Future<void> _show() => send(() async {
        final installation = await context.session.api.esimInstallation(_esim.id);
        if (mounted) setState(() => _installation = installation);
      });

  Future<void> _remind(EsimAlerts alerts) => send(() async {
        final esim = await context.session.api.setEsimAlerts(_esim.id, alerts);
        if (mounted) setState(() => _esim = esim);
      });

  Future<void> _send() async {
    final sent = await showAbout<MyEsim>(context, (context) => _SendDialog(_esim));
    if (sent != null && mounted) setState(() => _esim = sent);
  }

  Future<void> _takeBack() async {
    final texts = context.texts;
    final isOpened = _esim.claim!.isOpened;
    if (!await confirm(context,
            title: texts.takeBackQuestion, detail: isOpened ? null : texts.takeBackDetail, warning: isOpened ? texts.takeBackOpened : null, action: texts.takeBack) ||
        !mounted) {
      return;
    }
    await send(() async {
      final esim = await context.session.api.takeEsimBack(_esim.id);
      if (mounted) setState(() => _esim = esim);
    });
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final MyEsim(:unit, :standing, :claim, :orderId, :orderReference, :alerts, :topUps) = _esim;
    final installation = _installation;
    final isLive = const {EsimState.ready, EsimState.installed, EsimState.active}.contains(standing.state);
    final canTopUp = context.session.esimTopUpsEnabled && (isLive || const {EsimState.used, EsimState.expired}.contains(standing.state));
    final hasLimit = [(unit: unit, standing: standing), ...topUps].any((one) => !hasNoLimit(one.unit.plan, one.standing));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
      BackLink(texts.myEsims, () => context.go(myEsimsPath)),
      _About(unit.plan, standing, details: _deviceAndDates(context, unit)),
      if (topUps.isNotEmpty)
        Panel(
          child: SizedBox(
            width: double.infinity,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
              Heading(texts.topUps, style: context.type.titleLarge),
              for (final (:unit, :standing) in topUps)
                Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
                  _StateTag(standing, isTopUp: true),
                  Text(asWritten(context, unit.plan.name), style: context.type.titleMedium),
                  PlanFacts(unit.plan),
                  if (standing.usage != null) _UsageFacts(unit.plan, standing),
                ]),
            ]),
          ),
        ),
      if (canTopUp) OutlinedButton(onPressed: () => context.push(topUpsPath(_esim.id)), child: Text(texts.topUp)),
      if (error != null) ErrorNote(error),
      if (isLive || standing.state == EsimState.used)
        Panel(
          child: SizedBox(
            width: double.infinity,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Heading(texts.emailReminders, style: context.type.titleLarge),
              if (isLive && hasLimit) TickRow(label: texts.remindLowData, value: alerts.lowData, onChanged: (isOn) => _remind((lowData: isOn, ending: alerts.ending))),
              TickRow(label: texts.remindEnding, value: alerts.ending, onChanged: (isOn) => _remind((lowData: alerts.lowData, ending: isOn))),
            ]),
          ),
        ),
      if (standing.canInstall)
        installation == null
            ? SunButton(label: texts.howToInstall, onPressed: _show, isBusy: isBusy)
            : EsimInstaller(installation),
      if (claim != null || standing.canInstall)
        Panel(
          child: SizedBox(
            width: double.infinity,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
              Heading(claim == null ? texts.sendToTraveller : texts.sentToTraveller(asWritten(context, claim.email)), style: context.type.titleLarge),
              if (claim != null)
                Text(claim.isOpened
                    ? texts.claimOpened
                    : claim.expiresAt.isAfter(DateTime.now()) ? texts.linkUntil(ownDirection(context, dateText(context, claim.expiresAt.toLocal()))) : texts.linkExpired),
              Wrap(spacing: 12, runSpacing: 12, children: [
                if (standing.canInstall) OutlinedButton(onPressed: isBusy ? null : _send, child: Text(claim == null ? texts.send : texts.sendLinkAgain)),
                if (claim != null)
                  OutlinedButton(onPressed: isBusy ? null : _takeBack, style: OutlinedButton.styleFrom(foregroundColor: Brand.error), child: Text(texts.takeBack)),
              ]),
            ]),
          ),
        ),
      if (isLive) const _Connecting(),
      Fact(texts.orderNumber, [asWritten(context, orderReference)]),
      Wrap(spacing: 12, runSpacing: 12, children: [
        // Orders are part of the shop.
        if (context.session.esimsEnabled) OutlinedButton(onPressed: () => context.go('/esims/orders/$orderId'), child: Text(texts.viewOrder)),
        OutlinedButton(onPressed: () => context.go('/help/new'), child: Text(texts.getHelp)),
      ]),
    ]);
  }
}

/// The plans that the supplier would put on an eSIM. Each is an order of its own, and is paid like any other.
class TopUpsPage extends StatefulWidget {
  const TopUpsPage(this.id, {super.key});

  final String id;

  @override
  State<TopUpsPage> createState() => _TopUpsPageState();
}

class _TopUpsPageState extends State<TopUpsPage> with Sending {
  final _more = <EsimPlan>[];

  /// The page after those that were loaded, or null when there is none.
  int? _next;

  Future<(List<EsimPlan>, int?)> _load(int page) async {
    final session = context.session;
    return session.api.esimTopUps(widget.id, (await EsimApi.places(session)).currency, page);
  }

  Future<List<EsimPlan>> _start() async {
    final (plans, next) = await _load(1);
    _more.clear();
    _next = next;
    return plans;
  }

  Future<void> _loadMore() => send(() async {
        final (plans, next) = await _load(_next!);
        if (mounted) setState(() { _more.addAll(plans); _next = next; });
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
      BackLink(texts.back, () => context.canPop() ? context.pop() : context.go('$myEsimsPath/${widget.id}')),
      Heading(texts.topUp, style: context.isWide ? context.type.displaySmall : null),
      Loaded(
        load: _start,
        builder: (context, plans, _) => plans.isEmpty
            ? EmptyScene(scene: 'empty', message: texts.noTopUps)
            : Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
                for (final plan in [...plans, ..._more])
                  Panel(
                    child: SizedBox(
                      width: double.infinity,
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
                        Heading(asWritten(context, plan.name), style: context.type.titleLarge),
                        PlanFacts(plan),
                        Text(texts.worksIn(plan.placeCount), style: context.font(16, weight: 650)),
                        if (PlanTags.hasAny(plan)) PlanTags(plan),
                        Text(moneyText(context, plan.price), style: context.type.headlineSmall),
                        MergeSemantics(child: Semantics(label: plan.name, child: BuyButton(plan.price.currency, [EsimWish.topUp(plan)], topUpOf: widget.id))),
                      ]),
                    ),
                  ),
                if (_next != null) OutlinedButton(onPressed: isBusy ? null : _loadMore, child: Text(texts.loadMore)),
                if (error != null) ErrorNote(error),
              ])),
    ]);
  }
}

/// Asks again how an eSIM stands when somebody comes back to the app, such as from the settings of their phone.
/// What is on the page stays when there is no answer: somebody may be abroad without a connection.
mixin _LooksAgain<T extends StatefulWidget> on State<T> {
  late final AppLifecycleListener _lifecycle;

  Future<void> look();

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(onResume: () => unawaited(look().onError<ApiFailure>((_, _) {})));
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }
}

class _SendDialog extends StatefulWidget {
  const _SendDialog(this.esim);

  final MyEsim esim;

  @override
  State<_SendDialog> createState() => _SendDialogState();
}

class _SendDialogState extends State<_SendDialog> with Sending {
  late final _email = TextEditingController(text: widget.esim.claim?.email);

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  Future<void> _send() => send(() async {
        final esim = await context.session.api.sendEsim(widget.esim.id, _email.text.trim());
        if (mounted) Navigator.pop(context, esim);
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Form(
      key: form,
      child: FormDialog(title: texts.sendToTraveller, action: texts.send, onSend: _send, isBusy: isBusy, error: error, children: [
        LabelledField(
          label: texts.email, controller: _email, autofocus: true, keyboard: TextInputType.emailAddress, maxLength: 254, validator: validEmail, textDirection: TextDirection.ltr, onSubmitted: _send),
      ]),
    );
  }
}

/// What it is and how it stands.
class _About extends StatelessWidget {
  const _About(this.plan, this.standing, {this.details});

  final EsimPlan plan;
  final EsimStanding standing;
  final String? details;

  @override
  Widget build(BuildContext context) {
    final checkedAt = standing.checkedAt?.toLocal();
    return Panel(
      color: Brand.skyLight, padding: EdgeInsets.all(context.isWide ? 28 : 20),
      child: SizedBox(
        width: double.infinity,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
          Semantics(liveRegion: true, child: _StateTag(standing)),
          Heading(asWritten(context, plan.name), style: context.isWide ? context.type.displaySmall : null),
          PlanFacts(plan),
          if (details case final details?) Text(details),
          if (standing.usage != null || const {EsimState.installed, EsimState.active}.contains(standing.state)) _UsageFacts(plan, standing),
          if (checkedAt != null)
            Text(
              context.texts.esimChecked(ownDirection(context, '${dateText(context, checkedAt)}, ${clockText(context, checkedAt)}')), style: context.font(16, color: Brand.muted)),
        ]),
      ),
    );
  }
}

/// Whether the plan has no limit, as the supplier says now or as it was sold.
bool hasNoLimit(EsimPlan plan, EsimStanding standing) => standing.usage?.isUnlimited ?? (plan.data ?? plan.roamingData)?.isUnlimited ?? false;

/// What is left of it, and until when.
class _UsageFacts extends StatelessWidget {
  const _UsageFacts(this.plan, this.standing);

  final EsimPlan plan;
  final EsimStanding standing;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final (usage, end) = (standing.usage, standing.usage?.end?.toLocal());
    final left = switch ((usage?.left, usage?.total)) {
      _ when hasNoLimit(plan, standing) => texts.unlimitedData,
      (final left?, final total?) => texts.dataLeftOf(megabytesText(context, left), megabytesText(context, total)),
      (final left?, null) => megabytesText(context, left),
      _ => texts.notKnownYet,
    };
    final share = usage?.left != null && (usage?.total ?? 0) > 0 ? usage!.left! / usage.total! : null;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
      Wrap(spacing: 32, runSpacing: 10, children: [
        Fact(texts.dataLeft, [left]),
        if (end != null) Fact(texts.planEnds, ['${dateText(context, end)}, ${clockText(context, end)}']),
      ]),
      // The words above say the same.
      if (share != null)
        ExcludeSemantics(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: LinearProgressIndicator(value: share.clamp(0, 1), minHeight: 10, borderRadius: BorderRadius.circular(5), backgroundColor: Brand.white, color: share <= .2 ? Brand.error : Brand.blue))),
    ]);
  }
}

/// Ways to put an eSIM on a phone. Nothing here needs a connection once it shows.
class EsimInstaller extends StatelessWidget {
  const EsimInstaller(this.installation, {super.key});

  final EsimInstallation installation;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final EsimInstallation(:iccid, :address, :code, :qr, :appleUrl, :androidUrl) = installation;
    final isApple = defaultTargetPlatform == TargetPlatform.iOS;
    final isAndroid = defaultTargetPlatform == TargetPlatform.android;
    return Panel(
      child: SizedBox(
        width: double.infinity,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
          Heading(texts.howToInstall, style: context.type.titleLarge),
          Text(texts.installOnce, style: context.font(17, weight: 650)),
          Text(texts.installWifi),
          // On the phone itself there is nothing to scan with.
          if (isApple || isAndroid) ...[
            SunButton(label: texts.installHere, onPressed: () => context.session.openLink(isApple ? appleUrl : androidUrl)),
            if (isApple) Text(texts.installNeedsIos, style: context.font(16, color: Brand.muted)),
          ],
          Text(texts.scanToInstall, style: context.type.titleMedium),
          Container(
            padding: const EdgeInsets.all(12), color: Brand.white,
            child: Semantics(image: true, label: texts.scanToInstall, child: ExcludeSemantics(child: QrImageView(data: qr, size: 200, padding: EdgeInsets.zero)))),
          Text(texts.enterByHand, style: context.type.titleMedium),
          Text(texts.enterByHandHow),
          if (!isAndroid) ...[CopyLine(texts.smdpAddress, address), CopyLine(texts.activationCode, code)],
          if (!isApple) CopyLine(texts.androidCode, qr),
          if (iccid != null) CopyLine('ICCID', iccid),
        ]),
      ),
    );
  }
}

class _Connecting extends StatelessWidget {
  const _Connecting();

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Panel(
      child: SizedBox(
        width: double.infinity,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
          Heading(texts.whenYouArrive, style: context.type.titleLarge), Text(texts.whenYouArriveHow),
          const SizedBox(height: 4),
          Heading(texts.noConnection, style: context.type.titleLarge), Text(texts.noConnectionHow),
        ]),
      ),
    );
  }
}

/// The way to the eSIMs while the shop, which has it otherwise, is closed.
class MyEsimsLink extends StatefulWidget {
  const MyEsimsLink({super.key});

  @override
  State<MyEsimsLink> createState() => _MyEsimsLinkState();
}

class _MyEsimsLinkState extends State<MyEsimsLink> {
  bool _isAsked = false;
  bool _hasAny = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_isAsked) unawaited(_find());
    _isAsked = true;
  }

  /// The page stands without it, so a failure is not shown.
  Future<void> _find() async {
    try {
      final esims = await context.session.api.myEsims();
      if (mounted) setState(() => _hasAny = esims.isNotEmpty);
    } on ApiFailure {
      return;
    }
  }

  @override
  Widget build(BuildContext context) => !_hasAny
      ? const SizedBox.shrink()
      : Padding(
          padding: const EdgeInsets.only(top: 16),
          child: Panel(
            onTap: () => context.go(myEsimsPath), child: SizedBox(width: double.infinity, child: Heading(context.texts.myEsims, style: context.type.titleLarge))),
        );
}

/// An eSIM that somebody was sent a link to. They need no account: a code at the same address shows that it is them.
class ClaimPage extends StatefulWidget {
  const ClaimPage(this.token, {super.key});

  final String token;

  @override
  State<ClaimPage> createState() => _ClaimPageState();
}

class _ClaimPageState extends State<ClaimPage> with Sending, _LooksAgain {
  final _code = TextEditingController();
  ({String email, bool hasCode})? _opened;
  ApiFailure? _failure;
  String? _key;
  ClaimedEsim? _esim;
  bool _isAsked = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_isAsked) unawaited(_open());
    _isAsked = true;
  }

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  Future<void> _open() async {
    setState(() => _failure = null);
    try {
      if (widget.token.isEmpty) throw const ApiFailure(404, 'claim_invalid');
      final opened = await context.session.api.openEsimClaim(widget.token);
      if (mounted) setState(() => _opened = opened);
    } on ApiFailure catch (failure) {
      if (!mounted) return;
      // Nobody can mend a link that was copied in part.
      setState(() => _failure = failure.status == 400 ? const ApiFailure(404, 'claim_invalid') : failure);
    }
  }

  @override
  Future<void> look() async {
    final key = _key;
    if (_esim == null || key == null) return;
    try {
      final esim = await context.session.api.claimedEsim(widget.token, key);
      if (mounted) setState(() => _esim = esim);
    } on ApiFailure catch (failure) {
      // It was taken back. After an hour the code is only needed for something new, and what shows stays.
      if (failure.code == 'claim_invalid' && mounted) setState(() { _esim = null; _failure = failure; });
    }
  }

  Future<void> _sendCode() async {
    final isAgain = _opened!.hasCode;
    final isSent = await send(() => context.session.api.sendEsimClaimCode(widget.token), checksForm: false);
    if (!isSent || !mounted) return;
    setState(() { _opened = (email: _opened!.email, hasCode: true); _code.clear(); });
    if (isAgain) context.say(context.texts.newCodeSent);
  }

  Future<void> _confirm() => send(() async {
        final api = context.session.api;
        final key = _key ?? await api.confirmEsimClaim(widget.token, readPayoutCode(_code.text)!);
        // The code works once. What comes after it can be tried again.
        _key = key;
        try {
          final esim = await api.claimedEsim(widget.token, key);
          if (mounted) setState(() => _esim = esim);
        } on ApiFailure catch (failure) {
          if (failure.code == 'code_expired') _key = null;
          rethrow;
        }
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final failure = _failure;
    final opened = _opened;
    final esim = _esim;
    return EntryPage(scene: failure == null ? 'support' : 'error', title: texts.yourEsim, children: [
      if (failure != null) ...[
        ErrorNote(failureText(texts, failure)),
        if (failure.code != 'claim_invalid') OutlinedButton(onPressed: _open, child: Text(texts.retry)),
      ] else if (esim != null) ...[
        _About(esim.plan, esim.standing), const SizedBox(height: 20),
        if (esim.standing.canInstall) ...[EsimInstaller(esim.installation), const SizedBox(height: 20)],
        if (esim.standing.state case EsimState.ready || EsimState.installed || EsimState.active) const _Connecting(),
      ] else if (opened == null)
        const Center(child: CircularProgressIndicator())
      else ...[
        Text((opened.hasCode ? texts.codeSent : texts.codeGoesTo)(asWritten(context, opened.email))), const SizedBox(height: 24),
        ErrorNote(error),
        if (opened.hasCode)
          Form(
            key: form,
            child: LabelledField(
              label: texts.code, controller: _code, isCode: true, isPrivate: true, autofocus: true, keyboard: TextInputType.number, autofill: const [AutofillHints.oneTimeCode],
              textDirection: TextDirection.ltr, validator: (text) => notBlank(text) ?? (readPayoutCode(text)?.length == 8 ? null : texts.errorCode), onSubmitted: _confirm),
          ),
        const SizedBox(height: 24),
        SendButton(label: opened.hasCode ? texts.showEsim : texts.sendCode, onPressed: opened.hasCode ? _confirm : _sendCode, isBusy: isBusy),
        if (opened.hasCode) ...[const SizedBox(height: 12), TextButton(onPressed: isBusy ? null : _sendCode, child: Text(texts.sendAgain))],
      ],
    ]);
  }
}
