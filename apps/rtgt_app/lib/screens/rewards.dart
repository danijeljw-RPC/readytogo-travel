import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart' show Bidi;
import 'package:material_ui/material_ui.dart';

import '../api.dart';
import '../rewards.dart';
import '../theme.dart';
import '../widgets.dart';
import 'bookings.dart';
import 'trips.dart';

class RewardsPage extends StatelessWidget {
  const RewardsPage({super.key});

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      BackLink(texts.account, () => context.go('/account')), const SizedBox(height: 12),
      PageTitle(texts.points),
      Loaded(load: () => context.session.api.rewards(), builder: (_, rewards, reload) => _Programme(rewards, reload)),
    ]);
  }
}

class _Programme extends StatefulWidget {
  const _Programme(this.rewards, this.reload);

  /// As it was when the page opened, or after a payout was cancelled.
  final Rewards rewards;
  final Future<void> Function() reload;

  @override
  State<_Programme> createState() => _ProgrammeState();
}

class _ProgrammeState extends State<_Programme> with Sending {
  late Rewards _rewards = widget.rewards;
  bool _isAccepted = false;
  bool _isChanged = false;

  /// The API said that nobody can join now.
  bool _isClosed = false;

  final _heading = FocusNode();

  @override
  void didUpdateWidget(_Programme old) {
    super.didUpdateWidget(old);
    if (widget.rewards != old.rewards) _rewards = widget.rewards;
  }

  @override
  void dispose() {
    _heading.dispose();
    super.dispose();
  }

  bool get _canJoin => _rewards.canJoin && !_isClosed;

  /// The button that was pressed is gone, and the focus would be nowhere.
  void _focusHeading() => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _heading.requestFocus();
      });

  /// A payout that has ended gave its points back, so everything here is read again.
  Future<void> _reload() async {
    await widget.reload();
    if (mounted) _focusHeading();
  }

  Future<void> _join() async {
    await send(() async {
      final session = context.session;
      if (!await session.isSamePerson() || !mounted) return;
      _isChanged = false;
      try {
        final joined = await session.api.joinRewards(_rewards.terms!.version);
        if (mounted) setState(() { _rewards = joined; _isAccepted = false; });
      } on ApiFailure catch (failure) {
        if (!mounted) return;
        if (failure.code == 'rewards_not_running') _isClosed = true;
        if (failure.code != 'rewards_terms_changed') rethrow;
        setState(() => _isAccepted = false);
        final latest = await session.api.rewards();
        if (mounted) setState(() { _rewards = latest; _isChanged = latest.canJoin; });
      }
    });
    if (mounted && !_canJoin) _focusHeading();
  }

  /// Asking is part of what is sent once, so a second tap does not ask again.
  Future<void> _leave() async {
    final texts = context.texts;
    var hasLeft = false;
    await send(() async {
      final session = context.session;
      if (!await session.isSamePerson()) return;
      final latest = await session.api.rewards();
      if (!mounted) return;
      setState(() => _rewards = latest);
      if (!latest.isMember) return;
      final isSure = await confirm(
        context, title: texts.leavePointsQuestion, action: texts.leavePoints,
        content: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, spacing: 8, children: [
          Text(texts.pointsKept), PointsRows(latest),
        ]),
      );
      // The question may have stood there for a while.
      if (!isSure || !await session.isSamePerson() || !mounted) return;
      await session.api.leaveRewards();
      hasLeft = true;
      Rewards after;
      try {
        after = await session.api.rewards();
      } on ApiFailure {
        after = Rewards.left(latest);
      }
      if (mounted) setState(() => _rewards = after);
    });
    if (!mounted || _rewards.isMember) return;
    if (hasLeft) context.say(texts.leftPoints);
    _focusHeading();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 760),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Landing(_heading, child: Heading(texts.pointsProgramme, style: context.type.headlineSmall)), const SizedBox(height: 16),
        if (_rewards.haveTermsChanged) ...[PointsTerms(_rewards.terms!.body, version: _rewards.terms!.version, accepted: _rewards.acceptedTerms), const SizedBox(height: 28)],
        if (_rewards.showsBalance) ...[_Balance(_rewards), const SizedBox(height: 28)],
        Loaded(
          key: ValueKey((Payouts, widget.rewards)), load: () => context.session.api.payouts(),
          builder: (_, payouts, _) => _Payouts(payouts, canAsk: _rewards.showsBalance, reload: _reload)),
        if (_rewards.showsBalance) ...[
          Heading(texts.pointsActivity, style: context.type.titleLarge), const SizedBox(height: 12),
          Loaded(key: ValueKey((PointsPage, widget.rewards)), load: () => context.session.api.pointsActivity(), builder: (_, page, _) => _Activity(page)), const SizedBox(height: 28),
        ],
        if (_rewards.isMember) ..._membership(context) else _joining(context),
      ]),
    );
  }

  List<Widget> _membership(BuildContext context) => [
        if (_rewards.terms case final terms? when !_rewards.haveTermsChanged) ...[PointsTerms(terms.body), const SizedBox(height: 28)],
        ErrorNote(error),
        OutlinedButton(onPressed: isBusy ? null : _leave, child: Text(context.texts.leavePoints)),
      ];

  Widget _joining(BuildContext context) {
    final texts = context.texts;
    if (!_canJoin) return ErrorNote(texts.errorPointsNotRunning);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      PointsTerms(_rewards.terms!.body), const SizedBox(height: 12),
      if (_isChanged) ...[const SizedBox(height: 8), ErrorNote(texts.termsChanged)],
      TickRow(
        label: texts.acceptTerms, value: _isAccepted,
        onChanged: (value) {
          if (!isBusy) setState(() => _isAccepted = value);
        }),
      const SizedBox(height: 16), ErrorNote(error),
      SunButton(label: texts.joinPoints, onPressed: _isAccepted ? _join : null, isBusy: isBusy),
    ]);
  }
}

class _Balance extends StatelessWidget {
  const _Balance(this.rewards);

  final Rewards rewards;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Rewards(:joinedAt) = rewards;
    return Panel(
      color: Brand.skyPale,
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
        PointsRows(rewards, isMain: true),
        if (joinedAt != null) Text(texts.memberSince(dateText(context, joinedAt.toLocal())), style: context.font(16, color: Brand.muted)),
      ]),
    );
  }
}

class PointsRows extends StatelessWidget {
  const PointsRows(this.rewards, {super.key, this.isMain = false});

  final Rewards rewards;

  /// On the page itself: with what they are worth, and read out when they change.
  final bool isMain;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Rewards(:available, :pending, :reserved, :worth) = rewards;
    return Column(spacing: 8, children: [
      AmountRow(texts.pointsAvailable, pointsText(context, available), isMain: isMain, isLive: isMain),
      if (isMain && worth != null) AmountRow(texts.pointsValue, moneyText(context, worth)),
      AmountRow(texts.pointsPending, pointsText(context, pending)),
      if (reserved != 0) AmountRow(texts.pointsReserved, pointsText(context, reserved)),
    ]);
  }
}

/// The payouts so far, and the way to ask for one while there is none under way.
class _Payouts extends StatefulWidget {
  const _Payouts(this.payouts, {required this.canAsk, required this.reload});

  final Payouts payouts;
  final bool canAsk;
  final Future<void> Function() reload;

  @override
  State<_Payouts> createState() => _PayoutsState();
}

class _PayoutsState extends State<_Payouts> with Sending {
  /// Asking is part of what is sent once, so a second tap does not ask again.
  Future<void> _cancel(Payout payout) => send(() async {
        final texts = context.texts;
        final session = context.session;
        if (!await session.isSamePerson() || !mounted) return;
        final isSure = await confirm(
          context, title: texts.cancelPayoutQuestion, detail: moneyText(context, payout.amount), action: texts.cancelPayout, keep: texts.keepPayout);
        // The question may have stood there for a while.
        if (!isSure || !await session.isSamePerson() || !mounted) return;
        var outcome = texts.payoutIsCancelled;
        try {
          await session.api.cancelPayout(payout.id);
        } on ApiFailure catch (failure) {
          if (failure.code != 'payout_not_cancellable') rethrow;
          outcome = failureText(texts, failure);
        }
        if (!mounted) return;
        context.say(outcome);
        await widget.reload();
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Payouts(:open, :all, :channels) = widget.payouts;
    final latest = open ?? all.firstOrNull;
    final earlier = [for (final payout in all) if (payout != latest) payout];
    final parts = [
      if (latest != null) ...[
        Heading(texts.payouts, style: context.type.titleLarge),
        Panel(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
            PayoutView(latest),
            if (error != null) ErrorNote(error),
            if (latest.canCancel) OutlinedButton(onPressed: isBusy ? null : () => _cancel(latest), child: Text(texts.cancelPayout)),
          ]),
        ),
      ],
      if (widget.canAsk && open == null && channels.isNotEmpty) SunButton(label: texts.getPaidOut, onPressed: () => context.go('/rewards/payout')),
      if (earlier.isNotEmpty)
        Panel(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            for (final (index, payout) in earlier.indexed) ...[
              if (index > 0) const Padding(padding: EdgeInsets.symmetric(vertical: 14), child: Divider()),
              PayoutView(payout),
            ],
          ]),
        ),
    ];
    if (parts.isEmpty) return const SizedBox.shrink();
    return Padding(padding: const EdgeInsets.only(bottom: 28), child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: parts));
  }
}

/// How a payout stands, and who gets it.
class PayoutView extends StatelessWidget {
  const PayoutView(this.payout, {super.key});

  final Payout payout;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final Payout(:status, :channel, :amount, :name, :account, :requestedAt) = payout;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
      switch (status) {
        'Requested' => Tag.caution(texts.payoutRequested, icon: Icons.schedule),
        'Approved' => Tag.caution(texts.payoutApproved, icon: Icons.schedule),
        'Paying' => Tag.caution(texts.payoutPaying, icon: Icons.schedule),
        'Paid' => Tag.good(texts.payoutPaid, icon: Icons.check),
        'Cancelled' => _ended(texts.statusCancelled),
        'Rejected' => _ended(texts.payoutRejected),
        'Failed' => _ended(texts.payoutFailed),
        _ => _ended(status),
      },
      AmountRow(texts.payoutAmount, moneyText(context, amount), isMain: true),
      Fact(texts.recipient, [
        name,
        switch (account) { 'Email' => texts.email, 'Tag' => texts.recipientTag, 'Mobile number' => texts.phoneNumber, _ => account },
        channel,
      ]),
      Fact(texts.payoutDate, [dateText(context, requestedAt.toLocal())]),
    ]);
  }

  static Tag _ended(String label) => Tag(label, icon: Icons.close, color: Brand.muted, fill: Brand.skyPale);
}

class PointsTerms extends StatelessWidget {
  const PointsTerms(this.body, {super.key, this.version, this.accepted});

  final String body;

  /// Shown where it matters which one is accepted.
  final int? version;

  /// The version that the member accepted, when the terms have changed since.
  final int? accepted;

  @override
  Widget build(BuildContext context) => Panel(
        child: SizedBox(
          width: double.infinity,
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
            Heading(context.texts.pointsTerms, style: context.type.titleLarge),
            if (accepted != null) Align(alignment: AlignmentDirectional.centerStart, child: Tag.caution(context.texts.termsChanged, icon: Icons.info_outline)),
            if (version case final version?) Text(context.texts.termsVersion(version), style: context.font(16, color: Brand.muted)),
            if (accepted case final accepted?) Text(context.texts.acceptedTermsVersion(accepted), style: context.font(16, color: Brand.muted)),
            // Staff write these in one language, whichever one the page is in.
            Text(body, textDirection: Bidi.detectRtlDirectionality(body) ? TextDirection.rtl : TextDirection.ltr),
          ]),
        ),
      );
}

class _Activity extends StatefulWidget {
  const _Activity(this.first);

  final PointsPage first;

  @override
  State<_Activity> createState() => _ActivityState();
}

class _ActivityState extends State<_Activity> with Sending {
  late final _entries = [...widget.first.entries];
  late int? _next = widget.first.next;
  final _more = FocusNode();
  final _newest = FocusNode();

  /// Where the page that came last starts.
  int? _newFrom;

  @override
  void dispose() {
    _more.dispose();
    _newest.dispose();
    super.dispose();
  }

  Future<void> _loadMore() async {
    await send(() async {
      final session = context.session;
      if (!await session.isSamePerson()) return;
      final page = await session.api.pointsActivity(_next);
      if (!mounted) return;
      final shown = {for (final entry in _entries) entry.id};
      setState(() {
        _newFrom = _entries.length;
        _entries.addAll(page.entries.where((entry) => shown.add(entry.id)));
        _next = page.next;
      });
    });
    // The button can take the focus back once it is enabled again.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) (_next == null ? _newest : _more).requestFocus();
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_entries.isEmpty) return Text(context.texts.noActivity, style: context.font(17, color: Brand.muted));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Panel(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          for (final (index, entry) in _entries.indexed) ...[
            if (index > 0) const Padding(padding: EdgeInsets.symmetric(vertical: 14), child: Divider()),
            _EntryView(entry, focus: index == _newFrom ? _newest : null),
          ],
        ]),
      ),
      if (_next != null) ...[
        const SizedBox(height: 16), ErrorNote(error),
        OutlinedButton(focusNode: _more, onPressed: isBusy ? null : _loadMore, child: Text(context.texts.loadMore)),
      ],
    ]);
  }
}

class _EntryView extends StatelessWidget {
  const _EntryView(this.entry, {this.focus});

  final PointsEntry entry;
  final FocusNode? focus;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final PointsEntry(:kind, :points, :at, :booking, :esim) = entry;
    final (label, isChange) = switch (kind) {
      'Pending' => (texts.pointsPending, true),
      // These were pending before, so a plus sign would count them twice.
      'Available' => (texts.activityAvailable, false),
      'Reversed' => (texts.activityReversed, true),
      'Adjusted' => (texts.activityAdjusted, true),
      'Reserved' => (esim != null ? texts.activityHeldEsim : booking == null ? texts.activityHeld : texts.activityHeldBooking, true),
      'Released' => (entry.isFromCancelledBooking ? texts.activityReturned : texts.activityGivenBack, true),
      'Redeemed' => (booking == null && esim == null ? texts.activityPaidOut : texts.pointsUsed, false),
      _ => (texts.activityOther, true),
    };
    // Points that were paid out or used had left the balance when they were held.
    final change = kind == 'Redeemed' ? Text(label, style: context.type.titleMedium) : AmountRow(label, pointsText(context, points, isChange: isChange));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (focus case final focus?) Landing(focus, child: change) else change,
      Text(dateText(context, at.toLocal()), style: context.font(16, color: Brand.muted)),
      if (esim != null) Text(ownDirection(context, esim)),
      if (booking != null)
        TextButton(
          style: TextButton.styleFrom(padding: EdgeInsets.zero, alignment: AlignmentDirectional.centerStart),
          onPressed: () => context.go('/bookings/${booking.id}'), child: Text(ownDirection(context, booking.title))),
    ]);
  }
}
