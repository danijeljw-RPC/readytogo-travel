import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rtgt_artwork/rtgt_artwork.dart';

import '../esims.dart';
import '../fields.dart';
import '../hotel_view.dart';
import '../theme.dart';
import '../widgets.dart';
import 'esim_checkout.dart';
import 'esim_planner.dart';
import 'trips.dart';

/// The eSIMs that the customer has. They are there while the shop is closed too.
const myEsimsPath = '/esims/mine';

/// The ways into the shop.
enum EsimSection {
  plan(''), countries('countries'), regions('regions'), global('global'), cruises('cruises');

  const EsimSection(this.path);

  final String path;
  String get address => path.isEmpty ? '/esims' : '/esims/$path';
  String label(BuildContext context) => switch (this) {
        plan => context.texts.findMyPlan, countries => context.texts.countries, regions => context.texts.regions, global => context.texts.global, cruises => context.texts.cruises,
      };
}

/// The title and the parts of the shop. Without a part, the customer's own eSIMs are open.
List<Widget> esimHeader(BuildContext context, EsimSection? section) => [
      PageTitle(context.texts.esims),
      Wrap(spacing: 8, runSpacing: 8, children: [
        for (final one in EsimSection.values)
          if (one != EsimSection.cruises || context.session.esimCruisesEnabled) ChoiceButton(one.label(context), isChosen: one == section, onPressed: () => context.go(one.address)),
        ChoiceButton(context.texts.myEsims, isChosen: section == null, onPressed: () => context.go(myEsimsPath)),
      ]),
      const SizedBox(height: 24),
    ];

class EsimsPage extends StatelessWidget {
  const EsimsPage(this.section, {super.key});

  final EsimSection section;

  @override
  Widget build(BuildContext context) => WithPlaces(
        header: [
          ...esimHeader(context, section),
        ],
        builder: (context, places) => switch (section) {
          // Each keeps its own form.
          EsimSection.plan => EsimPlanner(places, key: const ValueKey('plan')),
          EsimSection.cruises => Loaded(load: () => context.session.api.esimPorts(), builder: (_, ports, _) => EsimPlanner(places, ports: ports)),
          EsimSection.countries => _Countries(places),
          EsimSection.regions => _Tiles([
              for (final region in places.regions)
                if (region.key != EsimRegion.global) _RegionTile(region),
            ]),
          EsimSection.global => switch (places.region(EsimRegion.global)) { final world? => _PlanList(places, region: world), null => const _Nothing() },
        },
      );
}

/// The plans for one country.
class EsimCountryPage extends StatelessWidget {
  const EsimCountryPage(this.code, {super.key});

  final String code;

  @override
  Widget build(BuildContext context) => WithPlaces(
        header: [BackLink(context.texts.countries, () => context.go(EsimSection.countries.address)), const SizedBox(height: 12)],
        builder: (context, places) => switch (places.country(code)) {
          final country? => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              _PlaceTitle(country.name, Artwork(country.assetKey, width: 72, height: 54)), _PlanList(places, country: country),
            ]),
          null => const _Nothing(),
        },
      );
}

class EsimRegionPage extends StatelessWidget {
  const EsimRegionPage(this.region, {super.key});

  final String region;

  @override
  Widget build(BuildContext context) => WithPlaces(
        header: [BackLink(context.texts.regions, () => context.go(EsimSection.regions.address)), const SizedBox(height: 12)],
        builder: (context, places) => switch (places.region(region)) {
          final found? => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              _PlaceTitle(found.name, Artwork(found.assetKey, width: 128, height: 96)),
              Folded(context.texts.countryCount(found.countries.length), columnWidth: 200, shown: 6, [for (final country in places.countries) if (found.countries.contains(country.code)) CountryLine(country)]),
              const SizedBox(height: 24), _PlanList(places, region: found),
            ]),
          null => const _Nothing(),
        },
      );
}

/// One plan: what it is, where it works and on which networks.
class EsimPlanPage extends StatelessWidget {
  const EsimPlanPage(this.id, {super.key});

  final String id;

  @override
  Widget build(BuildContext context) => WithPlaces(
        header: [
          BackLink(context.texts.back, () => context.canPop() ? context.pop() : context.go(EsimSection.plan.address)), const SizedBox(height: 12),
        ],
        // The one that was looked at has a price in this currency.
        hasCurrencies: false,
        builder: (context, places) => Loaded(load: () => context.session.api.esimPlan(id, places.currency), builder: (context, details, _) => _Details(places, details)),
      );
}

class _Details extends StatelessWidget {
  const _Details(this.places, this.details);

  final EsimPlaces places;
  final EsimPlanDetails details;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final plan = details.plan;
    final speed = planSpeed(texts, context, plan);
    final isElsewhere = plan.data != null && plan.roamingData != null;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Heading(asWritten(context, plan.name), style: context.isWide ? context.type.displaySmall : null), const SizedBox(height: 8),
      Text(moneyText(context, plan.price), style: context.type.headlineSmall), const SizedBox(height: 20),
      Panel(
        color: Brand.skyPale,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
          FactGrid(minimumWidth: 220, [
            Fact(texts.data, [planData(texts, context, plan.dataHere)]),
            if (isElsewhere)
              Fact(texts.dataRoaming, [planData(texts, context, plan.roamingData)]),
            if (speed != null) Fact(texts.speed, [speed]),
            Fact(texts.validity, [planValidity(texts, plan)]), Fact(texts.start, [planStart(texts, plan)]),
            Fact(texts.hotspot, [switch (plan.hotspot) { true => texts.hotspotYes, false => texts.hotspotNo, null => texts.notConfirmed }]),
          ]),
          if (PlanTags.hasAny(plan, withHotspot: false)) PlanTags(plan, withHotspot: false),
        ]),
      ),
      const SizedBox(height: 20), _Buy(places.currency, plan), const SizedBox(height: 28),
      Heading(texts.worksIn(details.countries.length), style: context.type.headlineSmall), const SizedBox(height: 12),
      FactGrid(minimumWidth: 300, [for (final country in details.countries) _PlanCountry(places, country)]),
    ]);
  }
}

/// How many of a plan to buy.
class _Buy extends StatefulWidget {
  const _Buy(this.currency, this.plan);

  final String currency;
  final EsimPlan plan;

  @override
  State<_Buy> createState() => _BuyState();
}

class _BuyState extends State<_Buy> {
  int _count = 1;

  @override
  Widget build(BuildContext context) => Wrap(crossAxisAlignment: WrapCrossAlignment.end, spacing: 20, runSpacing: 16, children: [
        CountField(label: context.texts.devices, value: _count, least: 1, most: 20, onChanged: (count) => setState(() => _count = count)),
        BuyButton(widget.currency, [EsimWish(_count, [(plan: widget.plan, places: const [], days: null)])]),
      ]);
}

class _PlanCountry extends StatelessWidget {
  const _PlanCountry(this.places, this.country);

  final EsimPlaces places;
  final EsimPlanCountry country;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final networks = [
      for (final network in country.networks ?? const <EsimNetwork>[])
        [asWritten(context, network.name), if (network.technologies.isNotEmpty) asWritten(context, network.technologies.join('/')), if (!network.isConfirmed) texts.possibly].join(' · '),
    ];
    return MergeSemantics(
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [
        Padding(padding: const EdgeInsets.only(top: 3), child: Artwork(places.country(country.code)?.assetKey ?? 'flag', width: 32, height: 24)),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(places.nameOf(country.code), style: context.type.titleSmall),
            if (country.isRoaming) Text(texts.roaming, style: context.font(16, color: Brand.muted)),
            if (networks.isEmpty) Text(texts.networkNotStated, style: context.font(16, color: Brand.muted)),
            for (final network in networks) Text(network, style: context.font(16, color: Brand.muted)),
          ]),
        ),
      ]),
    );
  }
}

/// Reads the places, and lets the customer choose another currency when there is one.
class WithPlaces extends StatelessWidget {
  const WithPlaces({super.key, required this.header, required this.builder, this.hasCurrencies = true});

  final List<Widget> header;
  final bool hasCurrencies;
  final Widget Function(BuildContext context, EsimPlaces places) builder;

  @override
  Widget build(BuildContext context) {
    final session = context.session;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      ...header,
      Loaded(
        load: () => EsimApi.places(session),
        builder: (context, places, reload) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (hasCurrencies && places.currencies.length > 1) ...[
            SizedBox(
              width: 180,
              child: ChoiceField<String>(
                label: context.texts.currency, value: places.currency, options: {for (final one in places.currencies) one: one},
                onChanged: (chosen) { session.shopCurrency = chosen; unawaited(reload()); })),
            const SizedBox(height: 20),
          ],
          if (places.currencies.isEmpty) const _Nothing() else builder(context, places),
        ]),
      ),
    ]);
  }
}

class _Nothing extends StatelessWidget {
  const _Nothing();

  @override
  Widget build(BuildContext context) => EmptyScene(scene: 'search', message: context.texts.noPlans);
}

class _PlaceTitle extends StatelessWidget {
  const _PlaceTitle(this.name, this.picture);

  final String name;
  final Widget picture;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 20),
        child: Row(spacing: 16, children: [picture, Expanded(child: Heading(name, style: context.isWide ? context.type.displaySmall : null))]),
      );
}

/// A flag with its country.
class CountryLine extends StatelessWidget {
  const CountryLine(this.country, {super.key});

  final EsimCountry country;

  @override
  Widget build(BuildContext context) => Row(spacing: 10, children: [
        Artwork(country.assetKey, width: 28, height: 21), Expanded(child: Text(country.name)),
      ]);
}

class _Tiles extends StatelessWidget {
  const _Tiles(this.tiles);

  final List<Widget> tiles;

  @override
  Widget build(BuildContext context) => tiles.isEmpty ? const _Nothing() : FactGrid(tiles, minimumWidth: 260);
}

class _Countries extends StatefulWidget {
  const _Countries(this.places);

  final EsimPlaces places;

  @override
  State<_Countries> createState() => _CountriesState();
}

class _CountriesState extends State<_Countries> {
  final _typed = TextEditingController();

  @override
  void dispose() {
    _typed.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return ListenableBuilder(
      listenable: _typed,
      builder: (context, _) {
        final typed = _typed.text.trim();
        // One with nothing for it only shows when it is asked for.
        final shown = typed.isEmpty ? [...widget.places.countries.where((country) => country.isAvailable)] : matching(widget.places.countries, typed, (country) => (country.name, [country.code, ...country.aliases]));
        return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
          LabelledField(label: texts.findCountry, controller: _typed),
          if (shown.isEmpty) Heading(texts.noCountry, style: context.type.titleLarge) else _Tiles([for (final country in shown) _CountryTile(country)]),
        ]);
      },
    );
  }
}

class _CountryTile extends StatelessWidget {
  const _CountryTile(this.country);

  final EsimCountry country;

  @override
  Widget build(BuildContext context) => _Tile(
        name: country.name, detail: country.from == null ? context.texts.notAvailable : context.texts.priceFrom(moneyText(context, country.from!)),
        picture: Artwork(country.assetKey, width: 48, height: 36), onTap: country.isAvailable ? () => context.push('/esims/country/${country.code}') : null);
}

class _RegionTile extends StatelessWidget {
  const _RegionTile(this.region);

  final EsimRegion region;

  @override
  Widget build(BuildContext context) => _Tile(
        name: region.name, detail: context.texts.countryCount(region.countries.length), picture: Artwork(region.assetKey, width: 72, height: 54),
        onTap: () => context.push('/esims/region/${region.key}'));
}

class _Tile extends StatelessWidget {
  const _Tile({required this.name, required this.detail, required this.picture, required this.onTap});

  final String name;
  final String detail;
  final Widget picture;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => MergeSemantics(
        child: Semantics(
          button: onTap != null,
          child: Panel(
            padding: const EdgeInsets.all(14), onTap: onTap,
            child: Row(spacing: 14, children: [
              picture,
              Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(name, style: context.type.titleMedium), Text(detail, style: context.font(16, color: Brand.muted)),
              ])),
            ]),
          ),
        ),
      );
}

/// What can be bought for a country or region.
class _PlanList extends StatefulWidget {
  const _PlanList(this.places, {this.country, this.region});

  final EsimPlaces places;
  final EsimCountry? country;
  final EsimRegion? region;

  @override
  State<_PlanList> createState() => _PlanListState();
}

class _PlanListState extends State<_PlanList> with Sending {
  bool? _isUnlimited;

  /// Pages after the first.
  final _more = <EsimPlan>[];
  int _page = 1;

  /// Counts the lists that were started, because a page can come after another list has taken its place.
  int _list = 0;

  Future<(List<EsimPlan>, int)> _load(int page) => context.session.api.esimPlans(
      currency: widget.places.currency, place: widget.country?.code, region: widget.region?.key, isUnlimited: _isUnlimited, page: page);

  Future<(List<EsimPlan>, int)> _start() async {
    final list = ++_list;
    final found = await _load(1);
    if (list == _list) {
      _more.clear();
      _page = 1;
    }
    return found;
  }

  Future<void> _loadMore() => send(() async {
        final list = _list;
        final (plans, _) = await _load(_page + 1);
        if (mounted && list == _list) setState(() { _more.addAll(plans); _page++; });
      });

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Wrap(spacing: 8, runSpacing: 8, children: [
        for (final (label, kind) in [(texts.allPlans, null), (texts.fixedData, false), (texts.unlimited, true)])
          ChoiceButton(label, isChosen: kind == _isUnlimited, onPressed: () => setState(() => _isUnlimited = kind)),
      ]),
      const SizedBox(height: 20),
      Loaded(
        key: ValueKey((_isUnlimited, widget.places.currency)), load: _start,
        builder: (context, found, _) {
          final (first, total) = found;
          final plans = [...first, ..._more];
          if (plans.isEmpty) return const _Nothing();
          return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            FactGrid(minimumWidth: 320, gap: 16, [
              for (final plan in plans) PlanCard(plan, coverage: widget.region == null ? null : texts.coversOf(plan.places.length, widget.region!.countries.length)),
            ]),
            if (plans.length < total)
              Padding(padding: const EdgeInsets.only(top: 20), child: OutlinedButton(onPressed: isBusy ? null : _loadMore, child: Text(texts.loadMore))),
            Padding(padding: const EdgeInsets.only(top: 12), child: ErrorNote(error)),
          ]);
        },
      ),
    ]);
  }
}

/// A plan in a list, with the price for one.
class PlanCard extends StatelessWidget {
  const PlanCard(this.plan, {super.key, this.coverage});

  final EsimPlan plan;

  /// How much of a region it covers.
  final String? coverage;

  @override
  Widget build(BuildContext context) => Panel(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
          Heading(asWritten(context, plan.name), style: context.type.titleLarge),
          PlanFacts(plan),
          Text(coverage ?? context.texts.worksIn(plan.placeCount), style: context.font(16, weight: 650)),
          if (PlanTags.hasAny(plan)) PlanTags(plan),
          SizedBox(
            width: double.infinity,
            child: Wrap(alignment: WrapAlignment.spaceBetween, crossAxisAlignment: WrapCrossAlignment.center, spacing: 16, runSpacing: 8, children: [
              Text(moneyText(context, plan.price), style: context.type.headlineSmall), DetailsButton(plan),
            ]),
          ),
        ]),
      );
}

/// Opens a plan's own page.
class DetailsButton extends StatelessWidget {
  const DetailsButton(this.plan, {super.key});

  final EsimPlan plan;

  @override
  Widget build(BuildContext context) =>
      MergeSemantics(child: Semantics(label: plan.name, child: OutlinedButton(onPressed: () => context.push('/esims/plans/${plan.id}'), child: Text(context.texts.details))));
}

/// How much data, for how long, and what happens to the speed.
class PlanFacts extends StatelessWidget {
  const PlanFacts(this.plan, {super.key});

  final EsimPlan plan;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final speed = planSpeed(texts, context, plan);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('${planData(texts, context, plan.dataHere)} · ${planValidity(texts, plan)}', style: context.type.titleMedium),
      if (plan.dataElsewhere case final data?) Text('${texts.dataRoaming}: ${planData(texts, context, data)}'),
      if (speed != null) Text(speed), Text(planStart(texts, plan), style: context.font(16, color: Brand.muted)),
    ]);
  }
}

/// Only what the supplier has confirmed.
class PlanTags extends StatelessWidget {
  const PlanTags(this.plan, {super.key, this.withHotspot = true});

  final EsimPlan plan;
  final bool withHotspot;

  static bool hasAny(EsimPlan plan, {bool withHotspot = true}) => plan.technologies.contains('5G') || (withHotspot && plan.hotspot != null);

  @override
  Widget build(BuildContext context) => Wrap(spacing: 8, runSpacing: 8, children: [
        if (plan.technologies.contains('5G')) const Tag.good('5G', icon: Icons.signal_cellular_alt),
        if (withHotspot && plan.hotspot == true) Tag.good(context.texts.hotspot, icon: Icons.wifi_tethering),
        if (withHotspot && plan.hotspot == false) Tag.caution(context.texts.hotspotNo, icon: Icons.wifi_tethering_off),
      ]);
}
