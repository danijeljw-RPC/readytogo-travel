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

/// Where a ship calls. Its country or territory decides which plans work there.
class EsimPort {
  EsimPort.fromJson(Json json)
      : key = json['key'] as String, name = json['name'] as String, aliases = _strings(json['aliases']), place = json['place'] as String, country = json['country'] as String;

  final String key;
  final String name;
  final List<String> aliases;

  /// The code of that country.
  final String place;
  final String country;
}

/// Where somebody on a cruise wants to be online.
enum EsimService {
  inPort('InPort'), atSea('AtSea'), combined('Combined');

  const EsimService(this.key);
  static EsimService read(Object? key) => values.firstWhere((one) => one.key == key);

  final String key;
  String label(Texts texts) => switch (this) { inPort => texts.inPort, atSea => texts.atSea, combined => texts.atSeaAndInPort };
}

/// A cruise as the customer describes it.
class EsimCruise {
  const EsimCruise({required this.service, required this.line, required this.ship, required this.dates, required this.stops});

  final EsimService service;
  final String line;
  final String ship;
  final DateTimeRange? dates;
  final List<EsimStop> stops;

  /// Days without a port. Null as long as a port has no dates.
  int? get seaDays {
    final dates = this.dates;
    if (dates == null || stops.any((stop) => stop.dates == null)) return null;
    bool isAtSea(DateTime day) => !stops.any((stop) => !day.isBefore(stop.dates!.start) && !day.isAfter(stop.dates!.end));
    final first = dates.start;
    return [
      for (var day = first; !day.isAfter(dates.end); day = DateTime(day.year, day.month, day.day + 1))
        if (isAtSea(day)) day,
    ].length;
  }

  EsimCruise without(List<EsimStop> stops) => EsimCruise(service: service, line: line, ship: ship, dates: dates, stops: stops);

  Json toJson() => {
        'service': service.key, if (line.isNotEmpty) 'line': line, if (ship.isNotEmpty) 'ship': ship, if (dates case final at?) ..._range(at),
        'calls': [
          for (final stop in stops)
            {if (stop.port case final port?) 'port': port.key else 'place': stop.places.single, if (stop.dates case final at? when dates != null) ..._range(at)},
        ],
      };
}

Json _range(DateTimeRange dates) => {'from': dayOf(dates.start), 'to': dayOf(dates.end)};

/// The cruise that plans were bought for.
class EsimCruiseDetails {
  EsimCruiseDetails.fromJson(Json json)
      : line = json['line'] as String?, ship = json['ship'] as String?, seaDays = json['seaDays'] as int?, isInPortOnly = json['isInPortOnly'] as bool,
        calls = _all(json['calls'], (one) => (port: one['port'] as String?, place: one['place'] as String, from: EsimUnit._day(one['from']), to: EsimUnit._day(one['to'])));

  static EsimCruiseDetails? read(Object? json) => json == null ? null : EsimCruiseDetails.fromJson(json as Json);

  final String? line;
  final String? ship;
  final int? seaDays;

  /// Nothing that was chosen works at sea.
  final bool isInPortOnly;
  final List<({String? port, String place, DateTime? from, DateTime? to})> calls;
}

/// A plan that is proven to work on the ship.
class EsimShipPlan {
  EsimShipPlan.fromJson(Json json, String currency)
      : service = EsimService.read(json['service']), provider = json['provider'] as String, plan = EsimPlan.fromJson(json['plan'] as Json, currency);

  final EsimService service;
  final String provider;
  final EsimPlan plan;
}

/// What there is at sea. [needsDetails] when the ship or the dates are missing.
typedef EsimAtSea = ({bool needsDetails, List<EsimShipPlan> plans});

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
      : id = json['id'] as String, versionId = json['versionId'] as int, name = json['name'] as String, price = Money(currency, (json['amount'] as num).toDouble()),
        validityDays = json['validityDays'] as int?, activation = json['activation'] as String?, data = EsimData.read(json['data']), roamingData = EsimData.read(json['roamingData']),
        highSpeedMegabytes = ((json['highSpeed'] as Json?)?['megabytes'] as num?)?.toInt(), isHighSpeedDaily = (json['highSpeed'] as Json?)?['per'] == '24 hours',
        throttleKbps = json['throttleKbps'] as int?, hotspot = json['hotspot'] as bool?, technologies = json['technologies'] == null ? const [] : _strings(json['technologies']),
        places = _strings(json['places']), roamingPlaces = _strings(json['roamingPlaces']), placeCount = json['placeCount'] as int;

  final String id;

  /// Changes when the plan does, so that nobody buys something else than they saw.
  final int versionId;
  final String name;
  final Money price;
  final int? validityDays;
  final String? activation;

  /// Null when there is none, or nobody says.
  final EsimData? data;
  final EsimData? roamingData;

  /// What there is in the places that were asked about. Data for home when it works in any of them.
  EsimData? get dataHere => places.isNotEmpty && places.every(roamingPlaces.contains) ? roamingData : data ?? roamingData;

  /// Data that only some of those places have to do with. When none was asked about, that is the data for roaming of a plan that has both.
  EsimData? get dataElsewhere {
    final isOnlyForSome = places.isEmpty ? data != null : places.any(roamingPlaces.contains) && !places.every(roamingPlaces.contains);
    return isOnlyForSome ? roamingData : null;
  }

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
        plans = {for (final plan in _all(json['plans'], (one) => EsimPlan.fromJson(one, json['currency'] as String))) plan.id: plan},
        atSea = switch (json['atSea']) {
          final Json found => (needsDetails: found['status'] == 'DetailsNeeded', plans: _all(found['plans'], (one) => EsimShipPlan.fromJson(one, json['currency'] as String))), _ => null,
        };

  /// The first day, when the trip has dates.
  final DateTime? start;
  final List<EsimMatch> matches;
  final Map<String, EsimPlan> plans;

  /// Null when nobody asked for it.
  final EsimAtSea? atSea;
}

/// Plans to buy for one or more devices.
class EsimWish {
  const EsimWish(this.count, this.plans);

  /// One more plan for an eSIM that is there already.
  EsimWish.topUp(EsimPlan plan) : this(1, [(plan: plan, places: const [], days: null)]);

  /// A plan for a ship, for the whole cruise.
  EsimWish.atSea(this.count, EsimPlan plan, DateTimeRange dates) : plans = [(plan: plan, places: const [], days: (dates.start, dates.end))];

  /// What was found for travellers with the same need.
  EsimWish.option(EsimResults results, this.count, EsimOption option)
      : plans = [
          for (final EsimBundle(:planId, :firstDay, :lastDay, :places) in option.bundles)
            (
              plan: results.plans[planId]!, places: places,
              days: switch (results.start) {
                DateTime(:final year, :final month, :final day) => (DateTime(year, month, day + firstDay - 1), DateTime(year, month, day + lastDay - 1)), null => null,
              },
            ),
        ];

  final int count;
  final List<({EsimPlan plan, List<String> places, (DateTime, DateTime)? days})> plans;

  Json toJson() => {
        'count': count,
        'plans': [
          for (final (:plan, :places, :days) in plans)
            {
              'planId': plan.id, 'versionId': plan.versionId, if (places.isNotEmpty) 'places': places,
              if (days case (final from, final to)) ...{'from': dayOf(from), 'to': dayOf(to)},
            },
        ],
      };
}

/// One plan on one device.
class EsimUnit {
  EsimUnit.fromJson(Json json, String currency)
      : device = json['device'] as int, places = _strings(json['places']), from = _day(json['from']), to = _day(json['to']),
        isFailed = json['delivery'] == 'Failed', refund = EsimRefund.read(json['refund'] as Json?, currency),
        plan = EsimPlan.fromJson({...json, 'id': json['planId'], 'placeCount': (json['places'] as List).length}, currency);

  static DateTime? _day(Object? day) => day == null ? null : DateTime.parse(day as String);

  final int device;
  final EsimPlan plan;

  /// What it was chosen for, if that is known.
  final List<String> places;
  final DateTime? from;
  final DateTime? to;

  /// It is paid, and will never come.
  final bool isFailed;
  final EsimRefund? refund;

  /// The same for units that differ only in their device.
  String get likeness => '${plan.id} ${plan.versionId} $from $to $places $isFailed ${refund?.money.amount} ${refund?.points} ${refund?.isComplete}';
}

/// What goes back to the customer for one eSIM.
class EsimRefund {
  const EsimRefund._(this.money, this.points, {required this.isComplete});

  static EsimRefund? read(Json? json, String currency) =>
      json == null ? null : EsimRefund._(Money(currency, (json['money'] as num).toDouble()), json['points'] as int, isComplete: json['isComplete'] as bool);

  final Money money;
  final int points;

  /// False while some of the money is on its way.
  final bool isComplete;
}

enum EsimState { preparing, failed, refunded, ready, installed, active, used, expired, unusable }

/// Somebody else that an eSIM was sent to.
class EsimClaim {
  EsimClaim.fromJson(Json json) : email = json['email'] as String, expiresAt = DateTime.parse(json['expiresAt'] as String), isOpened = json['isOpened'] as bool;

  final String email;
  final DateTime expiresAt;

  /// They have seen how to install it, so nobody else can have it.
  final bool isOpened;
}

/// What was used of an eSIM, as the supplier last said.
class EsimUsage {
  EsimUsage.fromJson(Json json)
      : total = (json['totalMegabytes'] as num?)?.floor(), left = (json['leftMegabytes'] as num?)?.floor(), isUnlimited = json['isUnlimited'] as bool?,
        end = json['endsAt'] == null ? null : DateTime.parse(json['endsAt'] as String);

  /// In megabytes. Null when nobody knows, and when there is no limit.
  final int? total;
  final int? left;
  final bool? isUnlimited;
  final DateTime? end;
}

/// Which emails the customer wants about an eSIM.
typedef EsimAlerts = ({bool lowData, bool ending});

/// How an eSIM stands, as the supplier last said.
class EsimStanding {
  EsimStanding.fromJson(Json json)
      : state = EsimState.values.byName((json['state'] as String).toLowerCase()), isInstalled = json['isInstalled'] as bool?,
        checkedAt = json['checkedAt'] == null ? null : DateTime.parse(json['checkedAt'] as String), usage = json['usage'] == null ? null : EsimUsage.fromJson(json['usage'] as Json);

  final EsimState state;

  /// Null when the supplier has said nothing of it.
  final EsimUsage? usage;

  /// Null when nobody knows.
  final bool? isInstalled;
  final DateTime? checkedAt;

  bool get canInstall => state == EsimState.ready && isInstalled != true;
}

/// An eSIM that the customer has paid for.
class MyEsim {
  MyEsim.fromJson(Json json)
      : standing = EsimStanding.fromJson(json), topUps = _all(json['topUps'], (one) => (unit: EsimUnit.fromJson(one['unit'] as Json, 'AUD'), standing: EsimStanding.fromJson(one))), orderId = (json['order'] as Json)['id'] as String, orderReference = (json['order'] as Json)['reference'] as String,
        id = (json['unit'] as Json)['id'] as String, unit = EsimUnit.fromJson(json['unit'] as Json, 'AUD'),
        alerts = (lowData: (json['alerts'] as Json)['lowData'] as bool, ending: (json['alerts'] as Json)['ending'] as bool), claim = json['claim'] == null ? null : EsimClaim.fromJson(json['claim'] as Json);

  final String id;
  final String orderId;
  final String orderReference;

  /// Its price is not for showing: the order says in which currency it was.
  final EsimUnit unit;
  final EsimStanding standing;
  final EsimAlerts alerts;

  /// Plans that were bought for it later, oldest first.
  final List<({EsimUnit unit, EsimStanding standing})> topUps;
  final EsimClaim? claim;
}

/// What puts an eSIM on a phone. Whoever has it can use the eSIM.
class EsimInstallation {
  EsimInstallation.fromJson(Json json)
      : iccid = json['iccid'] as String?, address = json['smdpAddress'] as String, code = json['activationCode'] as String, qr = json['qr'] as String,
        appleUrl = Uri.parse(json['appleUrl'] as String), androidUrl = Uri.parse(json['androidUrl'] as String);

  /// Null when the supplier does not say.
  final String? iccid;
  final String address;
  final String code;

  /// Both of them in one, as a QR code holds them and as Android asks for them.
  final String qr;
  final Uri appleUrl;
  final Uri androidUrl;
}

/// An eSIM that somebody else bought, as the person it was sent to sees it.
class ClaimedEsim {
  ClaimedEsim.fromJson(Json json)
      : plan = EsimPlan.fromJson({...json['plan'] as Json, 'id': '', 'versionId': 0, 'amount': 0, 'placeCount': ((json['plan'] as Json)['places'] as List).length}, 'AUD'),
        standing = EsimStanding.fromJson(json), installation = EsimInstallation.fromJson(json['installation'] as Json);

  final EsimPlan plan;
  final EsimStanding standing;
  final EsimInstallation installation;
}

/// Plans with prices that stand for a few minutes.
class EsimQuote {
  EsimQuote.fromJson(Json json)
      : id = json['id'] as String, total = Money(json['currency'] as String, (json['total'] as num).toDouble()), expiresAt = DateTime.parse(json['expiresAt'] as String),
        orderId = json['orderId'] as String?, topUpOf = json['topUpOf'] as String?, cruise = EsimCruiseDetails.read(json['cruise']), units = _all(json['units'], (one) => EsimUnit.fromJson(one, json['currency'] as String));

  final String id;
  final Money total;
  final DateTime expiresAt;

  /// The order that was made from it.
  final String? orderId;

  /// The eSIM that it is a top-up for.
  final String? topUpOf;
  final EsimCruiseDetails? cruise;
  final List<EsimUnit> units;
}

enum EsimOrderState { unpaid, processing, paid, cancelled, expired }

class EsimOrder {
  EsimOrder.fromJson(Json json)
      : id = json['id'] as String, reference = json['reference'] as String, payUntil = DateTime.parse(json['payUntil'] as String), points = json['points'] as int, topUpOf = json['topUpOf'] as String?, cruise = EsimCruiseDetails.read(json['cruise']),
        state = switch (json['status']) {
          'Paid' => EsimOrderState.paid, 'Cancelled' => EsimOrderState.cancelled, 'Expired' => EsimOrderState.expired,
          _ => json['isPaymentProcessing'] as bool ? EsimOrderState.processing : EsimOrderState.unpaid,
        },
        total = Money(json['currency'] as String, (json['total'] as num).toDouble()), toPay = Money(json['currency'] as String, (json['toPay'] as num).toDouble()),
        units = _all(json['units'], (one) => EsimUnit.fromJson(one, json['currency'] as String));

  final String id;
  final String reference;
  final EsimOrderState state;
  final DateTime payUntil;
  final Money total;

  /// The part that is paid with money. Points pay for the rest.
  final Money toPay;
  final int points;

  /// The eSIM that it is a top-up for.
  final String? topUpOf;
  final EsimCruiseDetails? cruise;
  final List<EsimUnit> units;
}

/// A number of points for a quote, and what that leaves to pay.
typedef PointsChoice = ({int points, Money toPay});

/// What can be used for a quote.
class EsimPoints {
  const EsimPoints._(this.balance, this.smallest, this.largest);

  /// Null when none can be used.
  static EsimPoints? read(Json json) => switch (json) {
        {'reasonCode': null, 'balance': final int balance, 'smallest': final int smallest, 'all': final int all, 'largestWithPayment': final int? most}
            when balance >= smallest && (balance >= all || most != null) =>
          EsimPoints._(balance, smallest, balance >= all ? all : balance < most! ? balance : most),
        _ => null,
      };

  final int balance;
  final int smallest;

  /// Some numbers below it can leave too little to charge. The API refuses those.
  final int largest;
}

/// Somewhere on a trip: a country, some of the countries of a region, or a port.
class EsimStop {
  const EsimStop({this.region, this.port, required this.places, this.dates, this.isOptional = false});

  /// Its key.
  final String? region;

  /// Where a ship calls.
  final EsimPort? port;
  final List<String> places;

  /// Null for the whole trip.
  final DateTimeRange? dates;

  /// A stopover that may be left out.
  final bool isOptional;
}

/// What a booked trip says about the eSIMs that it needs.
class EsimTripPlan {
  const EsimTripPlan({required this.tripId, required this.travellers, required this.dates, required this.stops, required this.unplaced});
  factory EsimTripPlan.fromJson(Json json, DateTime today) {
    DateTimeRange? range(Json days) {
      final (from, to) = (days['from'] as String?, days['to'] as String?);
      if (from == null || to == null) return null;
      final (start, end) = (DateTime.parse(from), DateTime.parse(to));
      // It can be tomorrow here already.
      return end.isBefore(today) ? null : DateTimeRange(start: start.isBefore(today) ? today : start, end: end);
    }

    return EsimTripPlan(
      tripId: json['tripId'] as String, travellers: json['travellers'] as int, dates: range(json), unplaced: _strings(json['unplaced']),
      stops: [
        for (final stop in (json['stops'] as List).cast<Json>())
          if (stop['from'] == null || range(stop) != null) EsimStop(places: [stop['place'] as String], dates: range(stop), isOptional: stop['isOptional'] as bool),
      ]);
  }

  final String tripId;
  final int travellers;

  /// Null when nobody knows, or it is over.
  final DateTimeRange? dates;
  final List<EsimStop> stops;

  /// Hotels and airports whose country is not known.
  final List<String> unplaced;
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

  Future<List<EsimPort>> esimPorts() async => _all((await get('v1/esims/ports') as Json)['ports'], EsimPort.fromJson);

  Future<(List<EsimPlan>, int)> esimPlans({required String currency, String? place, String? region, bool? isUnlimited, int page = 1}) async {
    final query = {'currency': currency, 'place': ?place, 'region': ?region, if (isUnlimited != null) 'data': isUnlimited ? 'unlimited' : 'fixed', 'page': '$page'};
    final answer = await get('v1/esims/plans?${Uri(queryParameters: query).query}') as Json;
    return (_all(answer['plans'], (one) => EsimPlan.fromJson(one, currency)), answer['total'] as int);
  }

  Future<EsimPlanDetails> esimPlan(String id, String currency) async =>
      EsimPlanDetails.fromJson(await get('v1/esims/plans/$id?currency=$currency') as Json);

  /// Either [dates] or [days] says how long the trip is.
  Future<EsimResults> searchEsims({
    required String currency, required List<EsimStop> stops, DateTimeRange? dates, int? days, required List<EsimNeed> needs, bool hotspot = false, EsimCruise? cruise,
  }) async => EsimResults.fromJson(await post('v1/esims/search', {
        'currency': currency,
        'stops': [
          for (final stop in stops)
            for (final place in stop.places)
              {if (stop.port case final port?) 'port': port.key else 'place': place, if (stop.dates case final at? when dates != null) ...{'from': dayOf(at.start), 'to': dayOf(at.end)}},
        ],
        if (dates != null) ...{'from': dayOf(dates.start), 'to': dayOf(dates.end)} else 'days': ?days,
        'travellers': [
          for (final need in needs)
            {'count': need.count, if (need.isUnlimited) 'data': {'isUnlimited': true} else if (need.megabytes case final megabytes?) 'data': {'megabytes': megabytes}},
        ],
        'hotspot': hotspot,
        if (cruise != null && cruise.service != EsimService.inPort) 'ship': {'line': cruise.line, 'name': cruise.ship},
      }) as Json);

  /// With [tripId], the order can be found at that trip. With [topUpOf], the plan goes on that eSIM. A [cruise] is kept with the order.
  Future<EsimQuote> quoteEsims(String currency, List<EsimWish> wishes, {String? tripId, String? topUpOf, EsimCruise? cruise}) async =>
      EsimQuote.fromJson(await postOnce('v1/esims/quotes', {'currency': currency, 'devices': [for (final wish in wishes) wish.toJson()], 'tripId': ?tripId, 'topUpOf': ?topUpOf, 'cruise': ?cruise?.toJson()}) as Json);
  /// The plans that fit on an eSIM, and the number of the page after them. Pages on which nothing fits are left out.
  Future<(List<EsimPlan>, int?)> esimTopUps(String id, String currency, int page) async {
    while (true) {
      final found = await get('v1/esims/mine/$id/top-ups?currency=$currency&page=$page') as Json;
      final plans = _all(found['plans'], (one) => EsimPlan.fromJson(one, currency));
      final hasMore = found['hasMore'] as bool;
      if (plans.isNotEmpty || !hasMore) return (plans, hasMore ? page + 1 : null);
      page++;
    }
  }
  Future<EsimTripPlan> esimTripPlan(String tripId) async => EsimTripPlan.fromJson(await get('v1/esims/trips/$tripId') as Json, DateUtils.dateOnly(DateTime.now()));
  Future<List<EsimOrder>> esimOrdersFor(String tripId) async => _all((await get('v1/esims/orders?tripId=$tripId') as Json)['orders'], EsimOrder.fromJson);
  Future<EsimQuote> esimQuote(String id) async => EsimQuote.fromJson(await get('v1/esims/quotes/$id') as Json);

  Future<EsimPoints?> esimPoints(EsimQuote quote) async => EsimPoints.read(await get('v1/esims/quotes/${quote.id}/points') as Json);

  /// Fails with the reason when this number cannot be used.
  Future<PointsChoice> esimPointsChoice(EsimQuote quote, int points) async {
    final answer = await get('v1/esims/quotes/${quote.id}/points?points=$points') as Json;
    final choice = answer['choice'] as Json?;
    if ((answer['reasonCode'] ?? choice?['reasonCode']) case final String reason) throw ApiFailure(409, reason);
    return (points: points, toPay: Money(quote.total.currency, (choice!['toPay'] as num).toDouble()));
  }

  /// The customer has confirmed that the devices can use eSIMs, or has the eSIM already.
  Future<EsimOrder> orderEsims(EsimQuote quote, PointsChoice? points) async => EsimOrder.fromJson(await post('v1/esims/orders', {
        'quoteId': quote.id, 'total': quote.total.amount, if (quote.topUpOf == null) 'devicesAreReady': true, if (points != null) ...{'points': points.points, 'toPay': points.toPay.amount},
      }) as Json);
  Future<EsimOrder> esimOrder(String id) async => EsimOrder.fromJson(await get('v1/esims/orders/$id') as Json);
  Future<Uri> esimPaymentPage(String orderId) async => Uri.parse((await post('v1/esims/orders/$orderId/payment', {'returnTo': 'app'}) as Json)['paymentUrl'] as String);
  Future<void> cancelEsimOrder(String id) => post('v1/esims/orders/$id/cancellation');

  /// These go on while the shop is closed.
  Future<List<MyEsim>> myEsims() async => _all((await get('v1/esims/mine') as Json)['esims'], MyEsim.fromJson);
  Future<MyEsim> myEsim(String id) async => MyEsim.fromJson(await get('v1/esims/mine/$id') as Json);
  Future<EsimInstallation> esimInstallation(String id) async => EsimInstallation.fromJson(await post('v1/esims/mine/$id/installation') as Json);
  Future<MyEsim> sendEsim(String id, String email) async => MyEsim.fromJson(await post('v1/esims/mine/$id/claim', {'email': email}) as Json);
  Future<MyEsim> setEsimAlerts(String id, EsimAlerts alerts) async => MyEsim.fromJson(await put('v1/esims/mine/$id/alerts', {'lowData': alerts.lowData, 'ending': alerts.ending}) as Json);
  Future<MyEsim> takeEsimBack(String id) async => MyEsim.fromJson(await delete('v1/esims/mine/$id/claim') as Json);

  /// Where the code for a link goes, and whether one is waiting there.
  Future<({String email, bool hasCode})> openEsimClaim(String token) async {
    final answer = await post('v1/esims/claims/open', {'token': token}) as Json;
    return (email: answer['email'] as String, hasCode: answer['hasCode'] as bool);
  }
  Future<void> sendEsimClaimCode(String token) => post('v1/esims/claims/code', {'token': token});

  /// What shows the eSIM for an hour.
  Future<String> confirmEsimClaim(String token, String code) async => (await post('v1/esims/claims/confirmation', {'token': token, 'code': code}) as Json)['key'] as String;
  Future<ClaimedEsim> claimedEsim(String token, String key) async => ClaimedEsim.fromJson(await post('v1/esims/claims/installation', {'token': token, 'key': key}) as Json);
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
