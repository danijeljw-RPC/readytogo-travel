import 'package:intl/intl.dart' show NumberFormat;
import 'package:material_ui/material_ui.dart';

import 'api.dart';
import 'booking.dart';
import 'l10n/app_localizations.dart';
import 'session.dart';
import 'widgets.dart';

List<T> _all<T>(Object? list, T Function(Json) read) => [for (final one in list! as List) read(one as Json)];
List<String> _strings(Object? list) => (list! as List).cast<String>();

/// A country or territory where an eSIM can be looked for.
class EsimCountry {
  EsimCountry.fromJson(Json json, String currency)
      : code = json['code'] as String, name = json['name'] as String, aliases = _strings(json['aliases']), assetKey = json['assetKey'] as String?,
        isAvailable = json['isAvailable'] as bool, from = json['fromAmount'] == null ? null : Money(currency, (json['fromAmount'] as num).toDouble());

  final String code;
  final String name;
  final List<String> aliases;
  final String? assetKey;
  final bool isAvailable;
  final Money? from;
}

/// A region, or a few countries that often go together.
class EsimRegion {
  EsimRegion.fromJson(Json json)
      : key = json['key'] as String, name = json['name'] as String, aliases = _strings(json['aliases']), assetKey = json['assetKey'] as String?, countries = _strings(json['countries']);

  static const global = 'global';

  final String key;
  final String name;
  final List<String> aliases;
  final String? assetKey;

  /// Their codes.
  final List<String> countries;
}

class EsimPlaces {
  EsimPlaces.fromJson(Json json)
      : currency = json['currency'] as String, currencies = _strings(json['currencies']),
        countries = _all(json['countries'], (one) => EsimCountry.fromJson(one, json['currency'] as String))..sort((a, b) => plainLetters(a.name).compareTo(plainLetters(b.name))),
        regions = _all(json['regions'], EsimRegion.fromJson);

  final String currency;

  /// In which something can be bought now.
  final List<String> currencies;

  /// By name.
  final List<EsimCountry> countries;
  final List<EsimRegion> regions;

  late final _byCode = {for (final country in countries) country.code: country};
  EsimCountry? country(String code) => _byCode[code];
  EsimRegion? region(String key) => regions.where((region) => region.key == key).firstOrNull;
  String nameOf(String code) => _byCode[code]?.name ?? code;
}

/// An amount of data. No plan is silent about it here: that is a null instead.
class EsimData {
  const EsimData(this.megabytes);

  static EsimData? read(Object? json) => json == null ? null : EsimData(((json as Json)['megabytes'] as num?)?.toInt());

  /// Null when unlimited.
  final int? megabytes;
  bool get isUnlimited => megabytes == null;
}

class EsimPlan {
  EsimPlan.fromJson(Json json, String currency)
      : id = json['id'] as String, name = json['name'] as String, price = Money(currency, (json['amount'] as num).toDouble()),
        validityDays = json['validityDays'] as int?, activation = json['activation'] as String?, data = EsimData.read(json['data']), roamingData = EsimData.read(json['roamingData']),
        highSpeedMegabytes = ((json['highSpeed'] as Json?)?['megabytes'] as num?)?.toInt(), isHighSpeedDaily = (json['highSpeed'] as Json?)?['per'] == '24 hours',
        throttleKbps = json['throttleKbps'] as int?, hotspot = json['hotspot'] as bool?, technologies = json['technologies'] == null ? const [] : _strings(json['technologies']),
        places = _strings(json['places']), roamingPlaces = _strings(json['roamingPlaces']), placeCount = json['placeCount'] as int;

  final String id;
  final String name;
  final Money price;
  final int? validityDays;
  final String? activation;

  /// Null when there is none, or nobody says.
  final EsimData? data;
  final EsimData? roamingData;

  /// What there is in the places that were asked about. Data for home when it works in any of them.
  EsimData? get dataHere => places.isNotEmpty && places.every(roamingPlaces.contains) ? roamingData : data ?? roamingData;

  /// Data that only some of those places have to do with.
  EsimData? get dataElsewhere => places.any(roamingPlaces.contains) && !places.every(roamingPlaces.contains) ? roamingData : null;

  /// What comes at full speed, each day or in all. Null when the supplier does not say.
  final int? highSpeedMegabytes;
  final bool isHighSpeedDaily;
  final int? throttleKbps;

  /// Null when the supplier has not confirmed either.
  final bool? hotspot;
  final List<String> technologies;

  /// Of the places that were asked about, those where it works.
  final List<String> places;

  /// Of those, the ones where it only roams.
  final List<String> roamingPlaces;

  /// Everywhere that it works.
  final int placeCount;
}

class EsimNetwork {
  EsimNetwork.fromJson(Json json)
      : name = json['name'] as String, technologies = json['technologies'] == null ? const [] : _strings(json['technologies']), isConfirmed = json['certainty'] == 'Confirmed';

  final String name;
  final List<String> technologies;
  final bool isConfirmed;
}

class EsimPlanCountry {
  EsimPlanCountry.fromJson(Json json)
      : code = json['place'] as String, isRoaming = json['isRoaming'] as bool, networks = json['networks'] == null ? null : _all(json['networks'], EsimNetwork.fromJson);

  final String code;
  final bool isRoaming;

  /// Null when the supplier does not say.
  final List<EsimNetwork>? networks;
}

class EsimPlanDetails {
  EsimPlanDetails.fromJson(Json json) : plan = EsimPlan.fromJson(json, json['currency'] as String), countries = _all(json['countries'], EsimPlanCountry.fromJson);

  final EsimPlan plan;
  final List<EsimPlanCountry> countries;
}

/// Some days of a trip in one country that are not covered. Days count from 1.
class EsimGap {
  EsimGap.fromJson(Json json) : place = json['place'] as String, firstDay = json['firstDay'] as int, lastDay = json['lastDay'] as int, reason = json['reason'] as String;

  final String place;
  final int firstDay;
  final int lastDay;
  final String reason;
}

/// One plan to buy, and what it is for.
class EsimBundle {
  EsimBundle.fromJson(Json json) : planId = json['planId'] as String, firstDay = json['firstDay'] as int, lastDay = json['lastDay'] as int, places = _strings(json['places']);

  final String planId;
  final int firstDay;
  final int lastDay;
  final List<String> places;
}

/// Plans that are bought together for one traveller.
class EsimOption {
  EsimOption.fromJson(Json json, String currency)
      : coversTrip = json['coversTrip'] as bool, price = Money(currency, (json['amount'] as num).toDouble()), total = Money(currency, (json['totalAmount'] as num).toDouble()),
        installations = json['installationCount'] as int, bundles = _all(json['bundles'], EsimBundle.fromJson), gaps = _all(json['gaps'], EsimGap.fromJson);

  final bool coversTrip;
  final Money price;

  /// For everyone with this need.
  final Money total;
  final int installations;
  final List<EsimBundle> bundles;
  final List<EsimGap> gaps;
}

enum EsimSort { cheapest, fewest, value }

/// What was found for travellers with the same need.
class EsimMatch {
  EsimMatch.fromJson(Json json, String currency)
      : count = json['count'] as int, data = EsimData.read(json['data']), isComplete = json['isComplete'] as bool, options = _all(json['options'], (one) => EsimOption.fromJson(one, currency)),
        gaps = _all(json['gaps'], EsimGap.fromJson),
        _ranking = {
          for (final (sort, key) in [(EsimSort.cheapest, 'cheapest'), (EsimSort.fewest, 'fewestInstallations'), (EsimSort.value, 'bestValue')])
            sort: ((json['ranking'] as Json)[key] as List).cast<int>(),
        };

  final int count;

  /// Null when any amount will do.
  final EsimData? data;

  /// False when there were too many combinations to compare them all.
  final bool isComplete;
  final List<EsimOption> options;
  final List<EsimGap> gaps;
  final Map<EsimSort, List<int>> _ranking;

  List<EsimOption> sorted(EsimSort sort) => [for (final index in _ranking[sort]!) options[index]];
}

class EsimResults {
  EsimResults.fromJson(Json json)
      : start = json['from'] == null ? null : DateTime.parse(json['from'] as String), matches = _all(json['travellers'], (one) => EsimMatch.fromJson(one, json['currency'] as String)),
        plans = {for (final plan in _all(json['plans'], (one) => EsimPlan.fromJson(one, json['currency'] as String))) plan.id: plan};

  /// The first day, when the trip has dates.
  final DateTime? start;
  final List<EsimMatch> matches;
  final Map<String, EsimPlan> plans;
}

/// Somewhere on a trip: a country, or some of the countries of a region.
class EsimStop {
  const EsimStop({this.region, required this.places, this.dates, this.isOptional = false});

  /// Its key.
  final String? region;
  final List<String> places;

  /// Null for the whole trip.
  final DateTimeRange? dates;

  /// A stopover that may be left out.
  final bool isOptional;
}

/// What one or more travellers want. Without megabytes and not unlimited, any amount will do.
class EsimNeed {
  const EsimNeed({this.count = 1, this.megabytes, this.isUnlimited = false});

  final int count;
  final int? megabytes;
  final bool isUnlimited;
}

/// The eSIM shop as customers see it. Nothing here needs a trip, a stay or a flight.
extension EsimApi on Api {
  /// The places in the customer's currency, or in one that there is something for.
  static Future<EsimPlaces> places(Session session) async {
    Future<EsimPlaces> read() async => EsimPlaces.fromJson(await session.api.get('v1/esims/places?currency=${session.shopCurrency}') as Json);
    final found = await read();
    if (found.currencies.isEmpty || found.currencies.contains(found.currency)) return found;
    session.shopCurrency = found.currencies.first;
    return read();
  }

  Future<(List<EsimPlan>, int)> esimPlans({required String currency, String? place, String? region, bool? isUnlimited, int page = 1}) async {
    final query = {'currency': currency, 'place': ?place, 'region': ?region, if (isUnlimited != null) 'data': isUnlimited ? 'unlimited' : 'fixed', 'page': '$page'};
    final answer = await get('v1/esims/plans?${Uri(queryParameters: query).query}') as Json;
    return (_all(answer['plans'], (one) => EsimPlan.fromJson(one, currency)), answer['total'] as int);
  }

  Future<EsimPlanDetails> esimPlan(String id, String currency) async =>
      EsimPlanDetails.fromJson(await get('v1/esims/plans/$id?currency=$currency') as Json);

  /// Either [dates] or [days] says how long the trip is.
  Future<EsimResults> searchEsims({
    required String currency, required List<EsimStop> stops, DateTimeRange? dates, int? days, required List<EsimNeed> needs, bool hotspot = false,
  }) async => EsimResults.fromJson(await post('v1/esims/search', {
        'currency': currency,
        'stops': [
          for (final stop in stops)
            for (final place in stop.places)
              {'place': place, if (stop.dates case final at? when dates != null) ...{'from': dayOf(at.start), 'to': dayOf(at.end)}},
        ],
        if (dates != null) ...{'from': dayOf(dates.start), 'to': dayOf(dates.end)} else 'days': ?days,
        'travellers': [
          for (final need in needs)
            {'count': need.count, if (need.isUnlimited) 'data': {'isUnlimited': true} else if (need.megabytes case final megabytes?) 'data': {'megabytes': megabytes}},
        ],
        'hotspot': hotspot,
      }) as Json);
}

const _marked = 'áàâãäåăāçčćéèêëěíìîïıñńóòôõöøōšśúùûüůýžźżğşđł';
const _plain = 'aaaaaaaaccceeeeeiiiiinnooooooossuuuuuyzzzgsdl';

/// Small letters without the most usual marks, so that a name is found however it is typed.
String plainLetters(String text) => String.fromCharCodes(text.toLowerCase().runes.map((rune) {
      final index = _marked.indexOf(String.fromCharCode(rune));
      return index < 0 ? rune : _plain.codeUnitAt(index);
    }));

/// Whether a place answers to what was typed. Lower is better, and null is not at all.
int? placeRank(String typed, String name, List<String> others) {
  final asked = plainLetters(typed.trim());
  final known = plainLetters(name);
  if (known.startsWith(asked)) return 0;
  if (others.any((other) => plainLetters(other) == asked)) return 0;
  if (known.split(RegExp(r'[\s\-(&]+')).any((word) => word.startsWith(asked))) return 1;
  if (others.any((other) => plainLetters(other).startsWith(asked))) return 2;
  return asked.length > 2 && known.contains(asked) ? 3 : null;
}

/// Those that answer to what was typed, the best first.
List<T> matching<T>(List<T> all, String typed, (String, List<String>) Function(T) namesOf) {
  final found = [
    for (final (index, one) in all.indexed)
      if (placeRank(typed, namesOf(one).$1, namesOf(one).$2) case final rank?) (rank, index, one),
  ]..sort((a, b) => a.$1 != b.$1 ? a.$1 - b.$1 : a.$2 - b.$2);
  return [for (final (_, _, one) in found) one];
}

String _numberText(BuildContext context, num number) =>
    (NumberFormat.decimalPattern(Localizations.localeOf(context).toLanguageTag())..maximumFractionDigits = 2).format(number);

/// "500 MB" or "1.5 GB", where a gigabyte is 1,000 megabytes.
String megabytesText(BuildContext context, int megabytes) =>
    asWritten(context, megabytes < 1000 ? '${_numberText(context, megabytes)} MB' : '${_numberText(context, megabytes / 1000)} GB');
String speedText(BuildContext context, int kbps) =>
    asWritten(context, kbps < 1000 ? '${_numberText(context, kbps)} kbps' : '${_numberText(context, kbps / 1000)} Mbps');

/// Never more than the supplier says: what is unknown is called that.
String planData(Texts texts, BuildContext context, EsimData? data) => switch (data) {
      EsimData(megabytes: final amount?) => megabytesText(context, amount), EsimData() => texts.unlimitedData, null => texts.dataNotStated,
    };

/// What happens to the speed, and whether that is each day or once. Null when there is nothing to say.
String? planSpeed(Texts texts, BuildContext context, EsimPlan plan) {
  final isUnlimited = plan.dataHere?.isUnlimited ?? false;
  final slow = plan.throttleKbps == null ? null : speedText(context, plan.throttleKbps!);
  final fast = plan.highSpeedMegabytes == null ? null : megabytesText(context, plan.highSpeedMegabytes!);
  return switch ((fast, slow)) {
    (final fast?, final slow?) => plan.isHighSpeedDaily ? texts.fastDailyThen(fast, slow) : texts.fastInAllThen(fast, slow),
    (final fast?, null) => plan.isHighSpeedDaily ? texts.fastDaily(fast) : texts.fastInAll(fast),
    (null, final slow?) => isUnlimited ? texts.slowedTo(slow) : texts.slowedAfter(slow),
    (null, null) => isUnlimited ? texts.fastUnknown : null,
  };
}

String planValidity(Texts texts, EsimPlan plan) => plan.validityDays == null ? texts.validityNotStated : texts.dayCount(plan.validityDays!);

String planStart(Texts texts, EsimPlan plan) => switch (plan.activation) {
      'OnFirstUse' => texts.startsOnFirstUse, 'OnInstall' => texts.startsOnInstall, 'OnAssignment' => texts.startsOnPurchase, _ => texts.startNotStated,
    };

/// Why nothing covers a place.
String gapText(Texts texts, String reason) => switch (reason) {
      'no_plan' || 'no_price' || 'not_for_sale' => texts.gapNone, 'hotspot_unconfirmed' => texts.gapHotspot, 'data_unknown' || 'validity_unknown' => texts.gapUnknown,
      'not_unlimited' => texts.gapUnlimited, 'data_short' => texts.gapData, 'dates_needed' || 'activation_unknown' => texts.gapDates, 'too_short' => texts.gapShort,
      _ => texts.gapOther,
    };
