import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// Stands in for the API, with one account and the answers the real one gives.
class FakeApi {
  FakeApi({this.isSignedIn = false, this.hasProfile = true, this.registrationOpen = true, this.locale = 'en-AU'});

  static const email = 'traveller@example.com';
  static const password = 'a long enough password';
  static const code = '12345678';

  final asked = <Uri>[];
  String? language;
  bool isSignedIn;

  /// Whose session it is. Another tab can change that.
  String customerId = 'c1';
  bool hasProfile;
  bool registrationOpen;
  bool couponsEnabled = false;
  bool rewardsEnabled = false;
  bool pointsAtCheckoutEnabled = false;
  bool esimsEnabled = false;
  bool esimCruisesEnabled = true;
  bool esimTopUpsEnabled = true;
  bool hotelsEnabled = true;
  bool flightsEnabled = true;
  bool flightDatesEnabled = false;
  bool activitiesEnabled = false;
  List<Map<String, Object?>> activities = [tour(), tour(id: '8', title: 'Night market walk', price: null, isRated: false)];
  static Map<String, Object?> tour({String id = '7', String title = 'Harbour kayak tour', num? price = 45, bool isRated = true}) => {
        'experienceId': id, 'title': title, 'summary': 'Paddle around the harbour.', 'photoUrl': 'https://pictures.example.com/kayak.jpg', 'rating': isRated ? 4.6 : null, 'ratingCount': isRated ? 231 : null,
        'duration': {'min': 120, 'max': 180}, 'fromPrice': price == null ? null : {'amount': price, 'currency': 'AUD'},
      };
  static Map<String, Object?> ticketKind(String category, String name, {int? from, int? to, bool needsCompany = false}) => {'category': category, 'name': name, 'minAge': from, 'maxAge': to, 'needsCompany': needsCompany};
  Map<String, Object?> activityPage = {
    for (final MapEntry(:key, :value) in tour().entries) if (key != 'summary') key: value,
    'description': ['Paddle around the harbour.'], 'photoUrls': <String>[], 'highlights': ['See the bridge'], 'included': ['Kayak'], 'excluded': ['Lunch'], 'itemsToBring': ['Towel'], 'notAllowed': ['Pets'],
    'notSuitableFor': <String>[], 'goodToKnow': ['You will get wet.'], 'meetingPoint': ['At the jetty.'], 'cancellation': 'Free cancellation up to 24 hours before.', 'minPeople': 1, 'maxPeople': 3,
    'dates': ['2027-06-01', '2027-06-03'], 'categories': [ticketKind('child', 'Child', from: 4, to: 12, needsCompany: true), ticketKind('adult', 'Adult', from: 13)],
  };
  List<Map<String, Object?>> activityOptions = [
    {
      'optionId': 'o', 'title': 'Morning', 'description': <String>[], 'meetingPoint': null, 'duration': 120, 'languages': <String>[], 'questions': <Object>[],
      'slots': [
        {'startsAt': '2027-06-03T09:30:00', 'startsAtZoned': null, 'isAvailable': true, 'price': {'amount': 90, 'currency': 'AUD'}, 'offerId': 'e1'},
        {'startsAt': '2027-06-03T11:30:00', 'startsAtZoned': null, 'isAvailable': false, 'price': null, 'offerId': null},
      ],
    },
  ];
  static Map<String, Object?> question(String id, String label, {String kind = 'text', bool isForEach = false, bool isRequired = true, List<(String, String)> choices = const []}) => {
        'questionId': id, 'scope': isForEach ? 'participant' : 'booking', 'kind': kind, 'label': label, 'isRequired': isRequired, 'maxLength': kind == 'text' ? 40 : null,
        'choices': [for (final (label, value) in choices) {'label': label, 'value': value}],
      };
  List<Map<String, Object?>> questions = [];

  /// Null until the organiser has made it.
  Map<String, Object?>? voucher = {
    'reference': 'KAYAK-1', 'ticketUrl': 'https://tickets.example.com/t/1', 'codes': [{'label': null, 'type': 'QR_CODE', 'code': 'QR-1'}, {'label': 'Gate code', 'type': null, 'code': '4711'}],
    'meetingPoint': ['At the jetty.'], 'instructions': ['Come early.'], 'itemsToBring': ['Towel'], 'notAllowed': <String>[], 'phone': '+61 2 5550 1234', 'email': 'kayak@example.com',
  };
  List<Map<String, Object?>> organiserMessages = [];

  /// A kayak tour for one.
  Map<String, Object?> activityBooking({String id = 'b1', String status = 'AwaitingAcceptance'}) {
    final made = booking(id: id, status: status, product: 'Experience', total: 90);
    ((made['currentRevision']! as Map)['components'] as List).first as Map
      ..['title'] = 'Harbour kayak tour'
      ..['experience'] = {
        'title': 'Harbour kayak tour', 'option': 'Morning', 'startsAt': '2027-06-03T09:30:00', 'startsAtZoned': null, 'duration': 120, 'meetingPoint': null,
        'participants': [{'name': 'Adult', 'count': 1, 'minAge': 13, 'maxAge': null}], 'questions': questions,
      }
      ..['lines'] = [
        {'kind': 'room', 'label': 'Option', 'values': ['Morning']}, {'kind': 'time', 'label': 'Starts', 'values': ['3 Jun 2027 09:30']}, {'kind': 'time', 'label': 'People', 'values': ['Adult: 1']},
        {'kind': 'terms', 'label': 'Cancellation terms', 'values': ['Free cancellation up to 24 hours before.']},
      ];
    return made;
  }
  List<Map<String, Object?>> datePrices = [];
  bool isOffline = false;
  bool isClosed = false;
  bool isVerified = true;
  bool hasTwoStep = false;
  String locale;
  Map<String, Object?> contact = {'givenName': null, 'familyName': null, 'phoneCountryCode': null, 'phoneNumber': null};
  final trips = <Map<String, Object?>>[];
  final travellers = <Map<String, Object?>>[];
  List<Map<String, Object?>> memberships = [];
  List<Map<String, Object?>> bookedMemberships = [];
  List<Map<String, Object?>> fittingProgrammes = [];
  List<Map<String, Object?>> preferences = [];
  static const programmes = [
    {'key': 'qantas-frequent-flyer', 'kind': 'Airline', 'name': 'Qantas Frequent Flyer'}, {'key': 'hilton-honors', 'kind': 'Hotel', 'name': 'Hilton Honors'},
  ];
  final calls = <String>[];
  final sent = <String, Map<String, dynamic>>{};
  final bookings = <Map<String, Object?>>[];
  final tickets = <Map<String, Object?>>[];
  List<Map<String, Object?>> stays = [stay(), stay(id: 'o2', name: 'Garden Inn', freeUntil: '2027-01-05T00:00:00Z')];

  /// The code that every hotel booking takes, for AUD 20 off.
  static const couponCode = 'RTGT-MJ6KER7NUK';
  final coupons = <Map<String, Object?>>[];
  static Map<String, Object?> coupon({String code = couponCode, String kind = 'fixed_amount', num value = 20, num? maximum, num minimum = 0, String terms = 'One stay booked with us.'}) => {
        'code': code, 'kind': kind, 'value': value, 'maximumDiscount': maximum, 'currency': 'AUD', 'minimumSpend': minimum, 'endsOn': '2027-06-30', 'terms': terms,
      };

  /// Whether customers can join the points programme now.
  bool isRunning = true;
  Map<String, Object?> rewards = points();
  static Map<String, Object?> points({
    bool isMember = false, int available = 0, int pending = 0, int reserved = 0, num? value = 0, String? terms = 'Points are yours.\n\nThey have no cash value.', int version = 1,
    bool? isOpen = true, String joinedAt = '2027-01-02T03:04:00Z', int? accepted,
  }) => {
        'acceptedTermsVersion': isMember ? accepted ?? version : null, 'isOpen': ?isOpen, 'isMember': isMember, 'joinedAt': isMember ? joinedAt : null, 'terms': terms == null ? null : {'version': version, 'body': terms},
        'balance': {'available': available, 'pending': pending, 'reserved': reserved}, 'pointsPerAud': value == null ? null : 100, 'value': value,
      };

  /// What there is something for sale in.
  List<String> esimCurrencies = ['AUD'];
  /// What fits on an eSIM, when that is not all plans on one page.
  List<List<Map<String, Object?>>>? topUpPages;
  List<Map<String, Object?>> esimPlans = [esimPlan(), esimPlan(id: 'p2', name: 'Europe endless', amount: 30, megabytes: null, places: ['FR', 'IT'], daily: 1000, kbps: 512)];

  final esimSearches = <Map<String, dynamic>>[];

  /// What a search finds. Without one, the first plan covers the whole trip.
  Map<String, Object?> Function(Map<String, dynamic> asked)? esimMatches;

  /// Without [megabytes] it is unlimited.
  static Map<String, Object?> esimPlan({
    String id = 'p1', String name = 'France 5 GB', num amount = 12.5, int? megabytes = 5000, int? days = 30, String? activation = 'OnFirstUse', List<String> places = const ['FR'], int? daily, int? inAll, int? kbps, bool? hotspot,
    List<String>? technologies,
  }) => {
        'id': id, 'versionId': 1, 'name': name, 'family': 'Fixed', 'amount': amount, 'validityDays': days, 'activation': activation, 'data': {'megabytes': megabytes, 'isUnlimited': megabytes == null}, 'roamingData': null,
        'highSpeed': daily == null && inAll == null ? null : {'megabytes': daily ?? inAll, 'per': daily == null ? 'Plan' : '24 hours'}, 'throttleKbps': kbps, 'hotspot': hotspot, 'technologies': technologies, 'places': places, 'roamingPlaces': <String>[], 'placeCount': places.length,
      };
  static Map<String, Object?> esimOption({num amount = 12.5, int count = 1, int installations = 1, List<Map<String, Object?>>? bundles, List<Map<String, Object?>> gaps = const [], int days = 7}) => {
        'coversTrip': gaps.isEmpty, 'amount': amount, 'totalAmount': amount * count, 'bundleCount': bundles?.length ?? 1, 'installationCount': installations, 'fastMegabytes': 5000, 'amountPerGigabyte': 2.5,
        'bundles': bundles ?? [{'planId': 'p1', 'firstDay': 1, 'lastDay': days, 'places': ['FR']}], 'gaps': gaps,
      };
  static Map<String, Object?> esimMatch(List<Map<String, Object?>> options, {int count = 1, Object? data, List<Map<String, Object?>> gaps = const [], bool isComplete = true, List<int>? fewest, List<int>? value}) {
    final all = [for (var index = 0; index < options.length; index++) index];
    return {'count': count, 'data': data, 'isComplete': isComplete, 'gaps': gaps, 'ranking': {'cheapest': all, 'fewestInstallations': fewest ?? all, 'bestValue': value ?? all}, 'options': options};
  }

  /// What the server says about a unit, so that the app is never tested with more than it gets.
  static List<dynamic> _fieldsOf(String schema) =>
      (((jsonDecode(File('../../docs/api/openapi.json').readAsStringSync()) as Map)['components'] as Map)['schemas'] as Map)[schema]['required'] as List;
  static final _unitFields = _fieldsOf('EsimQuoteUnit');

  /// What was quoted and ordered last.
  Map<String, Object?>? esimQuote;
  Map<String, Object?>? esimOrder;

  /// What a trip's bookings say about its eSIMs, by the trip's ID.
  final esimTripPlans = <String, Map<String, Object?>>{};

  /// The trip that the order was made for.
  String? esimOrderTrip;

  /// What the customer has for eSIMs: how many points, and the most that leave enough to charge.
  int esimBalance = 0;

  /// Refuses these calls with a code, once each.
  final esimRefusals = <String, (int, String)>{};

  /// What becomes of the order, as the payment page or time does it.
  void orderBecomes(String status, {bool isProcessing = false}) => esimOrder = {...esimOrder!, 'status': status, 'isPaymentProcessing': isProcessing};

  /// The eSIMs that are bought, by ID, as the list shows them.
  Map<String, Map<String, dynamic>> myEsims = {};

  /// What the supplier says when somebody opens one of them.
  Map<String, Map<String, dynamic>> esimNews = {};
  String esimCode = '48213907';
  bool esimCodeSent = false;
  static const esimLink = 'token-of-the-link', _esimKey = 'key-of-the-hour';
  static Map<String, dynamic> myEsim(String id, {int device = 1, String state = 'Ready', bool? isInstalled, Map<String, dynamic>? claim}) => {
        'order': {'id': 'o1', 'reference': 'RTGE-7K2M-9QXA', 'createdAt': '2027-01-02T03:04:00Z'}, 'state': state, 'isInstalled': isInstalled, 'checkedAt': null, 'usage': null, 'alerts': {'lowData': false, 'ending': false}, 'topUps': <Map<String, dynamic>>[], 'claim': claim,
        'unit': {
          for (final MapEntry(:key, :value) in esimPlan().entries) if (key != 'id' && key != 'placeCount') key: value,
          'id': id, 'planId': 'p1', 'device': device, 'number': device, 'places': const <String>[], 'from': null, 'to': null, 'delivery': 'Ready', 'refund': null,
        },
      };
  static const esimInstallation = {
    'iccid': '8944123456789012345', 'smdpAddress': 'smdp.example.com', 'activationCode': 'MATCH-1', 'qr': r'LPA:1$smdp.example.com$MATCH-1',
    'appleUrl': r'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA:1$smdp.example.com$MATCH-1',
    'androidUrl': r'https://esimsetup.android.com/esim_qrcode_provisioning?carddata=LPA:1$smdp.example.com$MATCH-1',
  };

  (int, Object?) _ownedEsims(String call, Map<String, dynamic> body) {
    if (esimRefusals.remove(call) case (final status, final code)) return (status, {'code': code});
    if (call.contains('/claims/')) {
      if (body['token'] != esimLink) return (404, {'code': 'claim_invalid'});
      switch (call) {
        case 'POST v1/esims/claims/open':
          return (200, {'email': 'k•••@example.com', 'expiresAt': '2027-02-01T03:04:00Z', 'hasCode': esimCodeSent});
        case 'POST v1/esims/claims/code':
          esimCodeSent = true;
          return (204, null);
        case 'POST v1/esims/claims/confirmation':
          return body['code'] == esimCode ? (200, {'key': _esimKey, 'expiresAt': '2027-01-02T04:04:00Z'}) : (400, {'code': 'code_wrong'});
        case 'POST v1/esims/claims/installation' when body['key'] == _esimKey:
          final {'unit': Map<String, dynamic> unit, 'state': state, 'isInstalled': isInstalled, 'checkedAt': checkedAt} = myEsims.values.first;
          return (200, {'plan': {for (final key in _fieldsOf('EsimTravellerPlan')) key: unit[key]}, 'state': state, 'isInstalled': isInstalled, 'checkedAt': checkedAt, 'usage': myEsims.values.first['usage'], 'installation': esimInstallation});
      }
      return (400, {'code': 'code_expired'});
    }
    if (call == 'GET v1/esims/mine') return (200, {'esims': myEsims.values.toList()});
    final [_, _, _, _, id, ...rest] = call.split(RegExp('[ /]'));
    final esim = myEsims[id];
    if (esim == null) return (404, {'code': 'esim_not_found'});
    switch ((call.split(' ').first, rest.firstOrNull)) {
      case ('GET', 'top-ups'):
        final page = int.parse(asked.last.queryParameters['page']!);
        return (200, {'currency': asked.last.queryParameters['currency'], 'plans': topUpPages?[page - 1] ?? esimPlans, 'hasMore': topUpPages != null && page < topUpPages!.length});
      case ('POST', 'installation'):
        return (200, esimInstallation);
      case ('POST', 'claim'):
        esim['claim'] = {'email': body['email'], 'sentAt': '2027-01-02T03:04:00Z', 'expiresAt': DateTime.now().add(const Duration(days: 30)).toUtc().toIso8601String(), 'isOpened': false};
      case ('DELETE', 'claim'):
        esim['claim'] = null;
      case ('PUT', 'alerts'):
        esim['alerts'] = {...body};
      default:
        esim.addAll(esimNews[id] ?? const {});
    }
    return (200, esim);
  }

  static const _ports = {'civitavecchia': ('Civitavecchia', 'IT'), 'marseille': ('Marseille', 'FR'), 'willemstad': ('Willemstad', 'CW')};
  /// As the API reads it. A plan called "sea" is for the ship.
  static Map<String, Object?>? _cruise(Map<String, dynamic>? asked, List<Map<String, Object?>> units) => asked == null ? null : {
        'service': asked['service'], 'line': asked['line'], 'ship': asked['ship'], 'from': asked['from'], 'to': asked['to'], 'seaDays': null, 'isInPortOnly': units.every((unit) => unit['planId'] != 'sea'),
        'calls': [
          for (final call in (asked['calls'] as List).cast<Map<String, dynamic>>())
            {'port': _ports[call['port']]?.$1, 'place': call['place'] ?? _ports[call['port']]!.$2, 'from': call['from'], 'to': call['to']},
        ],
      };

  (int, Object?) _esimSale(String call, Map<String, dynamic> body) {
    if (esimRefusals.remove(call) case (final status, final code)) return (status, {'code': code});
    final total = (esimQuote?['total'] ?? 0) as num;
    switch (call) {
      case 'POST v1/esims/quotes':
        esimOrderTrip = body['tripId'] as String?;
        var device = 0;
        final units = [
          for (final wish in (body['devices'] as List).cast<Map<String, dynamic>>())
            for (var one = 0; one < (wish['count'] as int); one++) ...[
              if (device++ >= 0)
                for (final asked in (wish['plans'] as List).cast<Map<String, dynamic>>())
                  {
                    for (final MapEntry(:key, :value) in esimPlans.firstWhere((plan) => plan['id'] == asked['planId']).entries) if (_unitFields.contains(key)) key: value,
                    'planId': asked['planId'], 'device': device, 'places': asked['places'] ?? const <String>[], 'from': asked['from'], 'to': asked['to'],
                  },
            ],
        ];
        esimQuote = {
          'id': 'q1', 'currency': body['currency'], 'total': units.fold<num>(0, (sum, unit) => sum + (unit['amount']! as num)), 'createdAt': '2027-01-02T03:04:00Z', 'expiresAt': '2027-01-02T03:19:00Z',
          'checkoutId': null, 'orderId': null, 'topUpOf': body['topUpOf'], 'cruise': _cruise(body['cruise'] as Map<String, dynamic>?, units), 'units': [for (final (index, unit) in units.indexed) {...unit, 'number': index + 1}],
        };
        return (201, esimQuote);
      case 'GET v1/esims/quotes/q1':
        return esimQuote == null ? (404, {'code': 'quote_not_found'}) : (200, esimQuote);
      case 'GET v1/esims/quotes/q1/points':
        final points = int.tryParse(asked.last.queryParameters['points'] ?? '');
        final all = (total * 100).round();
        return (200, {
          'currency': 'AUD', 'total': total, 'balance': esimBalance, 'pointsPerAud': 100, 'reasonCode': esimBalance == 0 ? 'points_not_a_member' : null, 'smallest': 1, 'largestWithPayment': all - 50, 'all': all,
          'choice': points == null ? null : {'points': points, 'reasonCode': points > all - 50 && points < all ? 'points_leave_too_little' : null, 'value': points / 100, 'toPay': (all - points) / 100},
        });
      case 'POST v1/esims/orders':
        esimOrder ??= {
          'id': 'o1', 'reference': 'RTGE-7K2M-9QXA', 'status': body['toPay'] == 0 ? 'Paid' : 'AwaitingPayment', 'createdAt': '2027-01-02T03:04:00Z', 'payUntil': '2027-01-02T03:34:00Z', 'currency': 'AUD',
          'total': total, 'toPay': body['toPay'] ?? total, 'points': body['points'] ?? 0, 'isPaymentProcessing': false, 'checkoutId': null, 'topUpOf': esimQuote!['topUpOf'], 'cruise': esimQuote!['cruise'], 'units': esimQuote!['units'],
        };
        esimQuote = {...esimQuote!, 'orderId': 'o1'};
        return (esimOrder!['points'] == (body['points'] ?? 0)) ? (201, esimOrder) : (409, {'code': 'order_already_placed'});
      case 'GET v1/esims/orders':
        return (200, {'orders': [if (esimOrder != null && asked.last.queryParameters['tripId'] == esimOrderTrip) esimOrder]});
      case 'GET v1/esims/orders/o1':
        return esimOrder == null ? (404, {'code': 'order_not_found'}) : (200, esimOrder);
      case 'POST v1/esims/orders/o1/payment':
        if (esimOrder!['status'] != 'AwaitingPayment') return (409, {'code': 'order_not_payable'});
        return (200, {'paymentUrl': 'https://pay.example/pay/esims/t1', 'expiresAt': '2027-01-02T03:34:00Z'});
      case 'POST v1/esims/orders/o1/cancellation':
        orderBecomes('Cancelled');
        return (200, esimOrder);
    }
    return (404, {'code': 'request_failed'});
  }

  static const _esimNames = [('AU', 'Australia', 'flag.au'), ('CW', 'Curaçao', 'flag.cw'), ('FR', 'France', 'flag.fr'), ('GB', 'United Kingdom', 'flag.gb'), ('IT', 'Italy', 'flag.it'), ('NO', 'Norway', 'flag.no'), ('SE', 'Sweden', 'flag.se')];

  /// Newest first. The API gives 20 at a time.
  final activity = <Map<String, Object?>>[];
  /// [points] are the exact ones. Older servers send only the whole ones, as `points`.
  static Map<String, Object?> entry(int id, {String kind = 'Pending', num points = 500, String? title, String? esim, String at = '2027-01-02T03:04:00Z'}) => {
        'id': id, 'kind': kind, 'points': points.truncate(), 'exactPoints': points, 'createdAt': at, 'booking': title == null ? null : {'checkoutId': 'b1', 'title': title}, 'esim': esim == null ? null : {'orderId': 'o1', 'name': esim},
      };

  /// While payouts are off, those already made are still listed.
  bool payoutsEnabled = true;

  /// None are open unless a test opens them.
  List<Map<String, Object?>> channels = [];
  static Map<String, Object?> channel([String name = 'PayPal', int minimum = 5000, num fee = 1.5]) => {'channel': name, 'minimumPoints': minimum, 'fee': fee};

  /// Newest first.
  final payouts = <Map<String, Object?>>[];
  static Map<String, Object?> payout({
    String id = 'p1', String status = 'Requested', String channel = 'PayPal', int points = 6000, num fee = 1.5, num amount = 58.5, String name = 'S••• T•••', String account = 's•••@example.com',
    String at = '2027-01-02T03:04:00Z',
  }) => {
        'id': id, 'status': status, 'channel': channel, 'points': points, 'fee': fee, 'amount': amount, 'recipient': {'name': name, 'account': account}, 'requestedAt': at,
        'endedAt': const {'Requested', 'Approved', 'Paying'}.contains(status) ? null : at,
      };

  /// What can be used at checkout, unless there is a coupon on it.
  Map<String, Object?> usable = usablePoints();
  static Map<String, Object?> usablePoints({int balance = 5000, int smallest = 100, int? largest, int step = 1, int pointsPerAud = 100}) => {
        'canUse': true, 'reasonCode': null, 'balance': balance, 'value': (balance * 100 ~/ pointsPerAud) / 100, 'pointsPerAud': pointsPerAud, 'smallest': smallest, 'largest': largest ?? balance, 'step': step,
      };
  static Map<String, Object?> noPoints(String reason) => {...usablePoints(), 'canUse': false, 'reasonCode': reason, 'smallest': null, 'largest': null, 'step': null};

  /// Each key with what it was used for, and the answer it got.
  final _pointsAnswers = <String, (String, int, String)>{};

  (int, Object?) _changePoints(Map<String, dynamic> body) {
    final key = keys.last.$2;
    if (_pointsAnswers[key] case (final asked, final status, final answer)?) {
      return asked == jsonEncode(body) ? (status, jsonDecode(answer)) : (409, {'code': 'idempotency_conflict'});
    }
    final revision = bookings.last['currentRevision']! as Map;
    final points = body['points'] as int?;
    final limit = usable['largest'] as int? ?? 0;
    final refusal = !const {'AwaitingAcceptance', 'ReadyForPayment'}.contains(bookings.last['status']) ? 'points_change_not_allowed'
        : points == null ? null
        : revision['couponCode'] != null ? 'points_with_coupon'
        : usable['canUse'] != true ? usable['reasonCode']! as String
        : points < (usable['smallest']! as int) ? 'points_too_few'
        : points > (usable['balance']! as int) ? 'points_too_many'
        : points > limit ? 'points_exceed_price'
        : points % (usable['step']! as int) != 0 ? 'points_not_whole_cents' : null;
    if (refusal == null && points != revision['points']) {
      final price = revision['price'] as num;
      final value = points == null ? 0 : (points * 100 ~/ (usable['pointsPerAud']! as int)) / 100;
      bookings.last = booking(id: bookings.last['id']! as String, total: ((price - value) * 100).round() / 100, discount: value, points: points, revision: (revision['number'] as int) + 1);
    }
    final (int, Object?) reply = refusal == null ? (200, bookings.last) : (409, {'code': refusal, 'checkout': bookings.last});
    _pointsAnswers[key] = (jsonEncode(body), reply.$1, jsonEncode(reply.$2));
    return reply;
  }

  /// What the code that works now was sent for, and what that came to. Null when there is none.
  (String, num)? _coded;
  void expireCode() => _coded = null;
  final _askedWith = <String, (String, String)>{};

  /// What a payout comes to, or why there cannot be one.
  (num?, (int, String)?) _plan(Map<String, dynamic> body) {
    final open = channels.where((channel) => channel['channel'] == body['channel']).firstOrNull;
    final points = body['points'] as int;
    final amount = ((points * 100 ~/ (rewards['pointsPerAud'] as int? ?? 100)) - ((open?['fee'] as num? ?? 0) * 100).round()) / 100;
    final refusal = body['customerId'] != customerId ? (409, 'payout_other_customer')
        : !payoutsEnabled ? (404, 'payouts_off')
        : open == null ? (409, 'payout_channel_closed')
        : (rewards['terms'] as Map?)?['version'] != body['termsVersion'] ? (409, 'rewards_terms_changed')
        : payouts.any((payout) => payout['endedAt'] == null) ? (409, 'payout_open')
        : points < (open['minimumPoints']! as int) ? (409, 'payout_points_too_few')
        : points > ((rewards['balance']! as Map)['available'] as int) ? (409, 'payout_points_too_many')
        : amount <= 0 ? (409, 'payout_amount_too_small') : null;
    return (amount, refusal);
  }

  (int, Object?) _sendPayoutCode(Map<String, dynamic> body) {
    final (amount, refusal) = _plan(body);
    if (refusal != null) return (refusal.$1, {'code': refusal.$2});
    _coded = (jsonEncode(body), amount!);
    return (200, {
      'channel': body['channel'], 'points': body['points'], 'fee': channels.firstWhere((channel) => channel['channel'] == body['channel'])['fee'], 'amount': amount,
      'recipient': payout()['recipient'], 'expiresAt': '2027-01-02T03:14:00Z',
    });
  }

  (int, Object?) _requestPayout(Map<String, dynamic> body, String key) {
    (int, Object?) refused(int status, String code) => (status, {'code': code});
    final details = jsonEncode({...body}..remove('code'));
    if (body['customerId'] != customerId) return refused(409, 'payout_other_customer');
    if (_askedWith[key] case (final id, final asked)) {
      return asked == details ? (201, payouts.firstWhere((payout) => payout['id'] == id)) : refused(409, 'idempotency_conflict');
    }
    final (amount, refusal) = _plan(body);
    if (refusal != null) return refused(refusal.$1, refusal.$2);
    if (_coded == null) return refused(409, 'payout_code_expired');
    if (_coded!.$1 != details || body['code'] != code) return refused(400, 'payout_code_wrong');
    if (_coded!.$2 != amount) return refused(409, 'payout_changed');
    _coded = null;
    final points = body['points'] as int;
    payouts.insert(0, payout(id: 'p${payouts.length + 1}', channel: body['channel'] as String, points: points, amount: amount!));
    _hold(points);
    _askedWith[key] = (payouts.first['id']! as String, details);
    return (201, payouts.first);
  }

  void _hold(int points) {
    final balance = rewards['balance']! as Map;
    rewards = {...rewards, 'balance': {...balance, 'available': (balance['available'] as int) - points, 'reserved': (balance['reserved'] as int) + points}};
  }

  /// The idempotency keys of the calls that had one.
  final keys = <(String, String)>[];

  /// Calls of this kind wait for these before they are answered.
  final waits = <String, Completer<void>>{};

  /// The next call of this kind takes effect, but its answer never arrives.
  final lost = <String>{};

  /// The next call of this kind is refused with this answer.
  /// What the airline needs to know about those who fly. Null until it has said.
  static Map<String, Object?>? passengerRules;
  final refusals = <String, (int, Map<String, Object?>)>{};
  Map<String, Object?> quote = {'canCancel': true, 'isEstimate': false, 'refundAmount': 400, 'cancellationFee': 50.5, 'currency': 'AUD', 'reasonCode': null};

  /// The supplier accepts a cancellation and finishes it later.
  bool isCancellingSlow = false;
  static Map<String, Object?> underWay(Object? amount, {bool isEstimate = false, num? points}) =>
      {'requestedAt': '2027-01-01T00:00:00.000Z', 'refundAmount': amount, 'cancellationFee': 50.5, 'currency': 'AUD', 'isEstimate': isEstimate, 'pointsReturned': points};

  static Map<String, Object?> booking({
    String id = 'b1', String status = 'AwaitingAcceptance', String product = 'Hotel', num total = 450.5, int revision = 1, num discount = 0, String? coupon, int? points, Object? used, String? payment, Object? refund, Object? cancellation, bool isOld = false, Object? itinerary, String terms = 'hash',
  }) => {
        'id': id, 'tripId': 'a', 'status': status, 'productTypes': [product],
        'components': [{'id': 'c1', 'product': product, 'status': 'Pending', 'amount': total, 'currency': 'AUD', 'refund': refund, 'cancellation': cancellation, 'itinerary': itinerary, 'points': used}],
        'travellers': [{'travellerId': 't1', 'givenName': 'Sam', 'familyName': 'Taylor'}],
        'currentRevision': {
          'number': revision, 'currency': 'AUD', 'price': total + discount, 'discount': discount, 'couponCode': coupon, 'points': points, 'total': total, 'termsHash': terms,
          'components': [{'offerId': 'o1', 'product': product, 'productDetail': 'Harbour Hotel, Queen room',
            'flight': !isOld && product == 'Flight' ? details() : null, 'passengerRules': passengerRules,
            'title': isOld ? null : product == 'Flight' ? 'Duffel Airways, SYD – HBA' : 'Harbour Hotel',
            'lines': [
              if (!isOld && product == 'Flight') ...[
                {'kind': 'time', 'label': 'Outbound flight', 'values': ['SYD – HBA', '9 Jan 2027 09:05 to 10:55', 'ZZ12']}, {'kind': 'time', 'label': 'Return flight', 'values': ['HBA – SYD', '12 Jan 2027 18:00 to 19:50', 'ZZ12']},
              ] else if (!isOld) ...[
                {'kind': 'room', 'label': 'Room', 'values': ['Queen room']}, {'kind': 'time', 'label': 'Check-in', 'values': ['9 Jan 2027']}, {'kind': 'time', 'label': 'Check-out', 'values': ['12 Jan 2027']}, {'kind': 'terms', 'label': 'Cancellation', 'values': ['Non-refundable']},
              ],
            ]}],
        },
        'acceptance': status == 'AwaitingAcceptance' ? null : acceptance(revision, total),
        'payments': [if (payment != null) {'id': 'p1', 'status': payment}],
      };

  /// The same booking with what it costs, item by item.
  static Map<String, Object?> withCosts(Map<String, Object?> booking, Map<String, Object?> change) {
    final revision = booking['currentRevision']! as Map;
    return booking..['costs'] = {
      'currency': 'AUD', 'price': revision['price'], 'base': null, 'taxes': null, 'fees': null, 'extras': <Object>[], 'discount': revision['discount'], 'points': revision['points'], 'total': revision['total'],
      'atProperty': 0, 'later': <Object>[], 'dueNow': 0, 'paid': <Object>[], 'refunded': <Object>[], 'refundOwed': <Object>[], 'isRefundUnknown': false, ...change,
    };
  }

  static Map<String, Object?> costItem(String name, num amount, {String category = 'bag', String? seat, String? currency}) =>
      {'category': category, 'name': name, 'seat': seat, 'origin': 'SYD', 'destination': 'HBA', 'quantity': 1, 'amount': amount, 'currency': ?currency};

  /// The same booking with an eSIM for AUD 6 and a ride voucher in the price.
  static Map<String, Object?> withAddOns(Map<String, Object?> booking, {bool esim = false, num? ride}) {
    final component = ((booking['currentRevision']! as Map)['components'] as List).first as Map<String, Object?>;
    component['addOns'] = [if (esim) {'kind': 'esim', 'price': 4, 'currency': 'USD', 'amount': 6}, if (ride != null) {'kind': 'ride', 'price': ride, 'currency': 'USD', 'amount': ride * 1.5}];
    component['lines'] = <Map<String, Object?>>[
      ...(component['lines']! as List).cast(),
      if (esim) {'kind': 'terms', 'label': 'eSIM', 'values': ['Australia · 1 GB', 'USD 4.00 (AUD 6.00)', 'Non-refundable, also if you cancel the stay.']},
      if (ride != null) {'kind': 'terms', 'label': 'Uber voucher', 'values': ['USD $ride.00', 'Non-refundable, also if you cancel the stay.']},
    ];
    return booking;
  }

  static Map<String, Object?> acceptance(Object? revision, Object? total) =>
      {'revisionNumber': revision, 'acceptedTotal': total, 'currency': 'AUD', 'termsHash': 'hash', 'policyVersion': 'checkout-v1'};

  static Map<String, Object?> ticket({String id = 'h1', String status = 'WaitingOnSupport', String category = 'General', String latest = 'Late arrival', String? booking, String? archivedAt, String? lockedAt}) => {
        'id': id, 'category': category, 'status': status, 'updatedAt': '2027-01-02T03:04:00Z', 'latestMessage': latest, 'rating': null, 'archivedAt': archivedAt, 'lockedAt': lockedAt,
        'bookingReference': booking, 'attachments': <Map<String, Object?>>[], 'messages': <Map<String, Object?>>[{'id': 'm1', 'authorType': 'Customer', 'body': latest, 'createdAt': '2027-01-02T00:00:00Z'}],
      };

  static Map<String, Object?> stay({
    String id = 'o1', String name = 'Harbour Hotel', String? freeUntil, String? freeUntilLocal, num price = 450.5, num stars = 4, num? score = 8.6, bool hasBreakfast = true,
    List<String>? amenities, num? distance,
  }) => {
        'offerId': id, 'propertyName': name, 'roomName': 'Queen room', 'rateName': hasBreakfast ? 'Breakfast included' : 'Room only', 'breakfastIncluded': hasBreakfast, 'refundable': freeUntil != null,
        'price': {'minimumTotal': price, 'returnedCurrency': 'AUD'}, 'address': '1 Quay Street', 'imageUrl': null, 'starRating': stars, 'guestRating': score,
        'freeCancellationUntil': freeUntil, 'freeCancellationUntilLocal': ?freeUntilLocal, 'payAtProperty': 0, 'amenities': amenities, 'distanceKm': distance,
      };

  /// What can be added to the flight that is held. Nothing unless a test says so.
  List<Map<String, Object?>> extras = [];
  List<Map<String, Object?>> chosenExtras = [];
  static Map<String, Object?> extraBag(String id, String name, {num amount = 50, int most = 1, int? mostInAll, int segment = 0}) => {
        'id': id, 'category': 'bag', 'name': name, 'kind': 'Prepaid', 'amount': amount, 'isAvailable': true, 'most': most, 'passengerTypes': ['adult', 'child'], 'isAdultsOnly': false,
        'seat': null, 'bag': {'type': 'Checked', 'pieces': 1, 'weightKg': 23, 'most': mostInAll}, 'segment': segment,
      };
  List<Map<String, Object?>> extraTravellers = [extraTraveller('t1'), extraTraveller('t2', type: 'infant', isMinor: true)];
  static Map<String, Object?> extraTraveller(String id, {String type = 'adult', bool isMinor = false}) => {'travellerId': id, 'type': type, 'isMinor': isMinor, 'mayHave': type != 'infant'};
  static Map<String, Object?> extraSeat(String number, {num amount = 0, String type = 'Standard', String? position, bool isAvailable = true, int segment = 0, List<String> types = const ['adult', 'child'], String id = ''}) => {
        'id': 'seat$segment$number$id', 'category': 'seat', 'name': 'Seat $number', 'kind': amount == 0 ? 'Free' : 'Prepaid', 'amount': amount, 'isAvailable': isAvailable, 'most': 1, 'passengerTypes': types,
        'isAdultsOnly': type == 'ExitRow',
        'seat': {'number': number, 'row': int.parse(number.substring(0, number.length - 1)), 'column': number.substring(number.length - 1), 'type': type, 'position': position}, 'bag': null, 'segment': segment,
      };
  static Map<String, Object?> extraOnRequest(String category) => {
        'id': category, 'category': category, 'name': 'MEAL SY', 'kind': 'OnRequest', 'amount': null, 'isAvailable': true, 'most': 1, 'passengerTypes': ['adult', 'child'], 'isAdultsOnly': false,
        'seat': null, 'bag': null, 'segment': 0,
      };

  static Map<String, Object?> bag(String kind, {int pieces = 1, num? weight}) => {'kind': kind, 'pieces': pieces, 'weightKg': weight};
  static Map<String, Object?> rule(bool? isAllowed, {bool isFree = false, num? fee}) =>
      {'allowed': isAllowed, 'isFree': isFree, 'fee': fee == null ? null : {'amount': fee, 'currency': 'AUD'}};
  static Map<String, Object?> fare({List<Map<String, Object?>>? bags, bool? isRefundable = false, num? changeFee = 95}) => {
        'name': 'Basic', 'bags': bags ?? [bag('checked'), bag('cabin', pieces: 2)], 'refund': rule(isRefundable), 'change': rule(true, fee: changeFee),
      };

  /// What a booking says about its flights: there with a stop overnight, and straight back.
  static Map<String, Object?> details({String leaves = '09:05'}) {
    Map<String, Object?> hop(String from, String fromName, String to, String toName, String leaves, String lands) => {
          'origin': from, 'originName': fromName, 'destination': to, 'destinationName': toName, 'marketingCarrier': 'ZZ', 'flightNumber': '12', 'departure': leaves, 'arrival': lands};
    return {
      'carrierName': 'Duffel Airways', 'carrierCode': 'ZZ', 'fare': fare(),
      'ways': [
        [
          hop('SYD', 'Sydney Airport', 'MEL', 'Melbourne Airport', '2027-01-09T$leaves:00+11:00', '2027-01-09T21:30:00+11:00'),
          hop('MEL', 'Melbourne Airport', 'HBA', 'Hobart Airport', '2027-01-10T06:00:00+11:00', '2027-01-10T07:15:00+11:00'),
        ],
        [hop('HBA', 'Hobart Airport', 'SYD', 'Sydney Airport', '2027-01-12T18:00:00+11:00', '2027-01-12T19:50:00+11:00')],
      ],
    };
  }

  List<Map<String, Object?>> flights = [flight(), flight(id: 'f2', isDirect: false)];
  static Map<String, Object?> flight({
    String id = 'f1', bool isDirect = true, String? carrier, num price = 210, bool? isRefundable = false, List<Map<String, Object?>>? bags, String? leaves, String code = 'ZZ', String number = '12', String to = 'HBA', String fare = 'Basic', String returns = '18:00',
  }) {
    Map<String, Object?> hop(String from, String to, String leaves, String lands, [String number = '12']) =>
        {'origin': from, 'destination': to, 'marketingCarrier': code, 'flightNumber': number, 'departure': leaves, 'arrival': lands};
    return {
      'offerId': id, 'marketingCarrier': code, 'carrierName': carrier ?? (isDirect ? 'Duffel Airways' : 'Slow Air'), 'stops': isDirect ? 0 : 1,
      'fare': {...FakeApi.fare(bags: bags, isRefundable: isRefundable), 'name': fare}, 'price': {'minimumTotal': price, 'returnedCurrency': 'AUD'},
      'segments': [
        if (isDirect) hop('SYD', to, '2027-01-09T${leaves ?? '09:05'}:00+11:00', '2027-01-09T${leaves == null ? '10:55' : '23:15'}:00+11:00', number)
        else ...[hop('SYD', 'MEL', '2027-01-09T20:00:00+11:00', '2027-01-09T21:30:00+11:00'), hop('MEL', 'HBA', '2027-01-10T06:00:00+11:00', '2027-01-10T07:15:00+11:00')],
        hop(to, 'SYD', '2027-01-12T$returns:00+11:00', '2027-01-12T19:50:00+11:00'),
      ],
      'segmentsPerLeg': [isDirect ? 1 : 2, 1],
    };
  }

  Map<String, Object?>? hotel;
  static Map<String, Object?> hotelDetails({String? phone = '+61 3 9000 0000', String? until, List<String> notes = const ['A deposit of AUD 1 is taken on arrival.'], int facilities = 7}) => {
        'name': 'Harbour Hotel', 'address': '1 Quay Street, Hobart 7000, Australia', 'phone': phone, 'email': null, 'checkInFrom': '14:00', 'checkInUntil': until, 'checkOutBy': '10:00',
        'overview': ['By the water.'], 'notes': notes, 'facilities': [for (var i = 1; i <= facilities; i++) 'Facility $i'],
      };

  /// What every hotel page shows. Without it, a page has the one room that was found.
  Map<String, Object?>? hotelPage;
  int _adults = 1;
  int _children = 0;
  /// What the hotel has sent for the booked stay.
  Map<String, Object?> laterExtras = {
    'isOpen': false, 'currency': 'AUD', 'travellers': <Object>[], 'segments': <Object>[], 'extras': <Object>[], 'taken': <Object>[], 'pending': null,
  };
  Map<String, Object?> flightRequests = {'flights': <Object>[], 'requests': <Object>[]};
  static Map<String, Object?> requestedFlight(String number, String origin, String destination, String date) =>
      {'id': '$number-$origin-$destination', 'number': number, 'origin': origin, 'destination': destination, 'date': date};
  /// What can be added to a stay before it is paid for. Nothing unless a test says so.
  List<Map<String, Object?>> esimPackages = [];
  List<num> rides = [];
  Map<String, Object?> _addOnChoice = {'esimPackageId': null, 'rideValue': null};
  List<Map<String, Object?>> deliveredAddOns = [];

  /// The supplier stops selling them once the customer wants to pay.
  bool areAddOnsGone = false;

  Map<String, Object?> stayRequests = {'canAsk': false, 'roomCount': 1, 'requests': <Object>[]};
  static Map<String, Object?> stayRequest(String id, String kind, {int room = 1, String? time, String? note, String status = 'Requested', Object? charge, bool canWithdraw = false}) =>
      {'id': id, 'roomNumber': room, 'kind': kind, 'arrivalTime': time, 'note': note, 'status': status, 'charge': charge, 'canWithdraw': canWithdraw, 'createdAt': '2027-01-01T00:00:00.000Z'};
  Map<String, Object?> stayChange = {'canChange': false, 'replacedBy': null, 'replaces': null};
  Map<String, Object?> changeRooms = {};
  final guestNames = <Map<String, Object?>>[];
  final nameChanges = <Map<String, Object?>>[];
  Map<String, Object?>? serviceDesk;
  bool isDeskDown = false;
  final deskContacts = <Map<String, Object?>>[];
  Map<String, Object?> flightTicket = {'bookingReference': null, 'airlineReferences': <Object>[], 'checkIns': <Object>[], 'ticketedAt': null, 'changes': <Object>[]};
  Map<String, Object?> arrival = {'confirmationNumber': null, 'notes': null, 'hasReceipt': false};
  static Map<String, Object?> hotelWith(List<Map<String, Object?>> rooms, {
    String name = 'Harbour Hotel', int adults = 1, int roomCount = 1, int children = 0, List<Map<String, Object?>>? occupancies, List<String> photos = const [], List<Map<String, Object?>> reviews = const [],
  }) => {
        'hotel': {...hotelDetails(), 'name': name, 'starRating': 4, 'guestRating': 8.6, 'reviewCount': 6812, 'photos': photos},
        'checkIn': '2027-01-09', 'checkOut': '2027-01-12', 'adults': adults, 'children': children, 'roomCount': roomCount,
        'occupancies': occupancies ?? [{'adults': adults, 'childAges': List.filled(children, 7)}], 'rooms': rooms, 'reviews': reviews,
      };
  static Map<String, Object?> room(List<Map<String, Object?>> offers, {String name = 'Queen room', List<String> photos = const []}) => {
        'name': name, 'description': ['Quiet, with a view of the harbour.'], 'photos': photos, 'beds': ['1 × Queen bed'], 'squareMetres': 28, 'sleeps': 2,
        'facilities': [for (var i = 1; i <= 8; i++) 'Amenity $i'], 'offers': offers,
      };

  late final http.Client client = MockClient((request) async {
    if (isOffline) throw http.ClientException('offline');
    final call = '${request.method} ${request.url.path.substring('/api/'.length)}';
    calls.add(call);
    asked.add(request.url);
    language = request.headers['accept-language'];
    final key = request.headers['idempotency-key'];
    if (!const {'GET', 'DELETE'}.contains(request.method) && call.contains('v1/checkouts') && !call.endsWith('/cancellation-reminder') && key == null) throw StateError('No key: $call');
    if (key != null) keys.add((call, key));
    await waits[call]?.future;
    final upload = RegExp(r'^POST v1/support/tickets/h1/messages/(\w+)/attachments$').firstMatch(call);
    if (upload != null) return _upload(request, upload[1]!);
    final body = request.body.isEmpty ? const <String, dynamic>{} : jsonDecode(request.body) as Map<String, dynamic>;
    sent[call] = body;
    final (status, answer) = refusals.remove(call) ?? (call == 'POST v1/me/rewards/payouts' && isSignedIn ? _requestPayout(body, key!) : _answer(call, body));
    if (lost.remove(call)) throw http.ClientException('lost');
    return http.Response.bytes(answer == null && status == 204 ? const [] : utf8.encode(jsonEncode(answer)), status);
  });

  /// Refuses files with this name, until it is cleared.
  String? refusedFile;
  http.Response _upload(http.Request request, String messageId) {
    final name = Uri.decodeComponent(request.headers['x-file-name']!);
    if (name == refusedFile) return http.Response('{"code": "attachment_type_unsupported"}', 422);
    final isTheirs = (tickets.last['messages']! as List).any((message) => (message as Map)['id'] == messageId && message['authorType'] == 'Customer');
    if (!isTheirs) return http.Response('{"code": "message_not_found"}', 404);
    final files = tickets.last['attachments']! as List;
    files.add({'id': 'f${files.length + 1}', 'messageId': messageId, 'originalFileName': name, 'sizeBytes': request.bodyBytes.length});
    return http.Response(jsonEncode(files.last), 201);
  }

  (int, Object?) _answer(String call, Map<String, dynamic> body) {
    (int, Object?) refused(int status, String code) => (status, {'code': code});
    (int, Object?) refusedWith(int status, String code) => (status, {'code': code, 'checkout': bookings.last});
    if (call.contains(' v1/') && !call.endsWith('v1/platform') && !call.contains('/esims/claims/') && !isSignedIn) return refused(401, 'request_failed');
    switch (call) {
      case 'GET v1/platform':
        return (200, {'registrationOpen': registrationOpen, 'couponsEnabled': couponsEnabled, 'rewardsEnabled': rewardsEnabled, 'payoutsEnabled': payoutsEnabled, 'pointsAtCheckoutEnabled': pointsAtCheckoutEnabled, 'esimsEnabled': esimsEnabled, 'esimCruisesEnabled': esimsEnabled && esimCruisesEnabled, 'esimTopUpsEnabled': esimsEnabled && esimTopUpsEnabled, 'hotelsEnabled': hotelsEnabled, 'flightsEnabled': flightsEnabled, 'flightDatesEnabled': flightDatesEnabled, 'experiencesEnabled': activitiesEnabled});
      case 'GET auth/get-session':
        return (200, isSignedIn ? {'user': {'email': email, 'name': 'Sam Taylor', 'twoFactorEnabled': hasTwoStep}} : null);
      case 'POST auth/sign-in/email':
        if (body['password'] != password) return refused(401, 'INVALID_EMAIL_OR_PASSWORD');
        if (!isVerified) return refused(403, 'EMAIL_NOT_VERIFIED');
        if (hasTwoStep) return (200, {'twoFactorRedirect': true});
        isSignedIn = true;
        return (200, {'user': {'email': email}});
      case 'POST auth/two-factor/verify-totp' || 'POST auth/two-factor/verify-backup-code':
        if (body['code'] != code) return refused(401, 'INVALID_CODE');
        isSignedIn = hasTwoStep = true;
        return (200, const {});
      case 'POST auth/two-factor/enable':
        if (body['password'] != password) return refused(400, 'INVALID_PASSWORD');
        return (200, {'totpURI': 'otpauth://totp/Ready:$email?secret=SETUPKEY&issuer=Ready', 'backupCodes': ['one-1', 'two-2']});
      case 'POST auth/sign-up/email':
        isVerified = hasProfile = false;
        return (200, const {});
      case 'POST auth/email-otp/verify-email':
        if (body['otp'] != code) return refused(400, 'INVALID_OTP');
        isVerified = true;
        return (200, const {});
      case 'POST auth/email-otp/send-verification-otp' || 'POST auth/email-otp/request-password-reset':
        return (200, const {});
      case 'POST auth/email-otp/reset-password':
        return body['otp'] == code ? (200, const {}) : refused(400, 'INVALID_OTP');
      case 'POST auth/sign-out':
        isSignedIn = false;
        return (200, const {});
      case 'GET v1/me':
        return hasProfile ? (200, {'id': customerId, 'status': isClosed ? 'Closed' : 'Active', 'preferredLocale': locale, 'contact': contact}) : refused(404, 'profile_not_found');
      case 'PUT v1/me':
        hasProfile = true;
        locale = body['preferredLocale'] as String;
        return (200, {'status': 'Active', 'preferredLocale': locale});
      case 'POST v1/me/close':
        final points = (rewards['balance']! as Map).values.fold(0, (sum, part) => sum + (part as int));
        if (!isClosed && points > 0 && body['pointsLost'] != points) {
          final pointsPerAud = rewards['pointsPerAud'] as int?;
          return (409, {'code': 'points_would_be_lost', 'points': points, 'value': pointsPerAud == null ? null : (points * 100 ~/ pointsPerAud) / 100});
        }
        isClosed = true;
        return (204, null);
      case 'PUT v1/me/contact':
        contact = body;
        return (200, contact);
      case 'GET v1/me/coupons':
        return (200, coupons);
      case _ when call.contains(' v1/esims/mine') || call.contains(' v1/esims/claims/'):
        return _ownedEsims(call, body);
      case _ when call.contains(' v1/esims') && !esimsEnabled:
        return refused(404, 'esims_off');
      case _ when call.contains(' v1/esims/quotes') || call.contains(' v1/esims/orders'):
        return _esimSale(call, body);
      case _ when call.startsWith('GET v1/esims/trips/'):
        final plan = esimTripPlans[call.split('/').last];
        return plan == null ? refused(404, 'trip_not_found') : (200, plan);
      case 'GET v1/esims/places':
        final currency = asked.last.queryParameters['currency']!;
        final isSold = esimCurrencies.contains(currency);
        return (200, {
          'currency': currency, 'currencies': esimCurrencies,
          'countries': [
            for (final (code, name, assetKey) in _esimNames)
              {'code': code, 'name': name, 'aliases': [if (code == 'GB') 'UK'], 'assetKey': assetKey, 'isAvailable': isSold && code != 'SE', 'fromAmount': isSold && code != 'SE' ? 12.5 : null},
          ],
          'regions': [
            for (final (key, name, countries) in [('nordic', 'Nordic countries', ['NO', 'SE']), ('europe', 'Europe', ['FR', 'GB', 'IT', 'NO', 'SE']), ('global', 'Global', [for (final (code, _, _) in _esimNames) code])])
              if (isSold) {'key': key, 'kind': 'Region', 'name': name, 'aliases': const <String>[], 'assetKey': 'region.$key', 'countries': countries},
          ],
        });
      case 'GET v1/esims/plans':
        final query = asked.last.queryParameters;
        final found = [for (final plan in esimPlans) if (query['data'] == null || (query['data'] == 'unlimited') == ((plan['data']! as Map)['isUnlimited'] as bool)) plan];
        return (200, {'currency': query['currency'], 'total': found.length, 'plans': found.skip((int.parse(query['page']!) - 1) * 30).take(30).toList()});
      case 'GET v1/esims/ports':
        return (200, {
          'ports': [
            for (final (key, name, alias, place, country) in [
              ('civitavecchia', 'Civitavecchia', 'Rome', 'IT', 'Italy'), ('marseille', 'Marseille', 'Provence', 'FR', 'France'), ('willemstad', 'Willemstad', 'Curacao', 'CW', 'Curaçao'),
            ])
              {'key': key, 'name': name, 'aliases': [alias], 'place': place, 'country': country},
          ],
        });
      case 'POST v1/esims/search':
        esimSearches.add(body);
        final found = esimMatches?.call(body) ?? {'travellers': [esimMatch([esimOption()])]};
        return (200, {'currency': body['currency'], 'from': body['from'], 'days': body['days'] ?? 7, 'questions': const <String>[], 'plans': esimPlans, 'atSea': body['ship'] == null ? null : {'status': 'DetailsNeeded', 'plans': const <Object>[]}, ...found});
      case _ when call.contains(' v1/me/rewards') && !rewardsEnabled:
        return refused(404, 'rewards_off');
      case 'GET v1/me/rewards':
        return (200, rewards);
      case 'POST v1/me/rewards/membership':
        if (rewards['isMember'] == true) return (200, rewards);
        if (!isRunning) return refused(409, 'rewards_not_running');
        if ((rewards['terms'] as Map?)?['version'] != body['termsVersion']) return refused(409, 'rewards_terms_changed');
        rewards = {...rewards, 'isMember': true, 'joinedAt': '2027-01-02T03:04:00Z', 'acceptedTermsVersion': body['termsVersion']};
        return (200, rewards);
      case 'DELETE v1/me/rewards/membership':
        rewards = {...rewards, 'isMember': false, 'joinedAt': null, 'acceptedTermsVersion': null};
        return (204, null);
      case 'GET v1/me/rewards/activity':
        final before = int.tryParse(asked.last.queryParameters['before'] ?? '');
        final rest = [for (final entry in activity) if (before == null || (entry['id']! as int) < before) entry];
        return (200, {'items': rest.take(20).toList(), 'next': rest.length > 20 ? rest[19]['id'] : null});
      case 'GET v1/me/rewards/payouts':
        return (200, {'channels': payoutsEnabled ? channels : const <Object>[], 'payouts': payouts});
      case 'POST v1/me/rewards/payouts/code':
        return _sendPayoutCode(body);
      case 'GET v1/trips':
        return (200, trips);
      case 'POST v1/trips':
        trips.add({...body, 'id': 'trip-${trips.length + 1}', 'status': 'Planning'});
        return (201, trips.last);
      case 'GET v1/memberships':
        return (200, memberships);
      case 'GET v1/travellers':
        return (200, travellers);
      case 'POST v1/travellers':
        travellers.add({...body, 'id': 'traveller-${travellers.length + 1}'});
        return (201, travellers.last);
    }
    switch (call.split('/')) {
      case ['POST v1', 'me', 'rewards', 'payouts', final id, 'cancel']:
        final index = payouts.indexWhere((payout) => payout['id'] == id);
        if (index < 0) return refused(404, 'payout_not_found');
        if (!const {'Requested', 'Cancelled'}.contains(payouts[index]['status'])) return refused(409, 'payout_not_cancellable');
        if (payouts[index]['status'] == 'Requested') {
          payouts[index] = {...payouts[index], 'status': 'Cancelled', 'endedAt': '2027-01-03T03:04:00Z'};
          _hold(-(payouts[index]['points']! as int));
        }
        return (200, payouts[index]);
      case ['GET v1', 'esims', 'plans', final id]:
        final plan = esimPlans.where((plan) => plan['id'] == id).firstOrNull;
        if (plan == null) return refused(404, 'plan_unavailable');
        return (200, {
          'currency': asked.last.queryParameters['currency'], ...plan,
          'countries': [
            for (final code in plan['places']! as List)
              {'place': code, 'isRoaming': code == 'IT', 'networks': code == 'FR' ? [{'name': 'Orange', 'technologies': ['4G', '5G'], 'certainty': 'Confirmed'}, {'name': 'SFR', 'technologies': null, 'certainty': 'Possible'}] : null},
          ],
        });
      case ['GET v1', 'search', 'destinations']:
        return (200, [{'destinationId': 'd1', 'name': 'Hobart', 'region': 'Tasmania, Australia'}]);
      case ['GET v1', 'search', 'airports']:
        return (200, [
          for (final (code, city) in [('SYD', 'Sydney'), ('HBA', 'Hobart')])
            if (city.toLowerCase().startsWith(asked.last.queryParameters['query']!.toLowerCase())) {'iataCode': code, 'name': '$city Airport', 'city': city},
        ]);
      case ['GET v1', 'countries']:
        return (200, [{'code': 'AU', 'name': 'Australia'}, {'code': 'DE', 'name': 'Germany'}]);
      case ['POST v1', 'search', 'hotels']:
        _adults = body['adults'] as int;
        _children = (body['childAges'] as List).length;
        return (200, {'offers': stays});
      case ['GET v1', 'search', 'hotels', final id]:
        final offer = stays.where((stay) => stay['offerId'] == id).firstOrNull;
        return offer == null ? refused(404, 'checkout_offer_not_found') : (200, hotelPage ?? hotelWith([room([offer])], name: offer['propertyName']! as String, adults: _adults, children: _children));
      case ['POST v1', 'search', 'experiences']:
        return (200, {'experiences': activities});
      case ['GET v1', 'search', 'experiences', final id]:
        return id == '7' ? (200, activityPage) : refused(404, 'experience_not_found');
      case ['POST v1', 'search', 'experiences', _, 'times']:
        return (200, {'experienceId': '7', 'date': body['date'], 'options': activityOptions});
      case ['GET v1', 'checkouts', _, 'components', _, 'voucher']:
        return voucher == null ? refused(404, 'voucher_not_available') : (200, voucher);
      case ['GET v1', 'checkouts', _, 'components', _, 'messages']:
        return (200, {'messages': organiserMessages});
      case ['POST v1', 'search', 'flights', 'dates']:
        return (200, {'currency': 'AUD', 'adults': body['adults'], 'children': body['children'], 'infants': body['infants'], 'prices': datePrices});
      case ['POST v1', 'search', 'flights']:
        return (200, {'offers': flights});
      case ['GET v1', 'checkouts']:
        return (200, bookings);
      case ['POST v1', 'checkouts']:
        final offer = (body['offerIds'] as List).first;
        // A ticket for some ages only takes a minor whose age is known.
        bool isMinor(Object? id) => travellers.any((traveller) => traveller['id'] == id && traveller['isMinor'] == true);
        final withoutAge = (body['travellerAssignments'] as List).cast<Map<String, Object?>>().where((going) => isMinor(going['travellerId']) && going['ageAtTravel'] == null);
        if (offer == 'e1' && withoutAge.isNotEmpty) return (400, {'code': 'traveller_party_mismatch', 'checkout': null});
        bookings.add(offer == 'e1' ? activityBooking() : booking(product: offer == 'f1' ? 'Flight' : 'Hotel'));
        return (201, bookings.last);
      case ['POST v1', 'checkouts', _, 'acceptance']:
        // The same yes again is fine, however far the booking has come since.
        if (jsonEncode(bookings.last['acceptance']) == jsonEncode(body)) return (200, bookings.last);
        if (bookings.last['status'] != 'AwaitingAcceptance') return refusedWith(409, 'checkout_not_awaiting_acceptance');
        final revision = bookings.last['currentRevision']! as Map;
        if (jsonEncode(acceptance(revision['number'], revision['total'])) != jsonEncode(body)) return refusedWith(409, 'checkout_acceptance_mismatch');
        bookings.last.addAll({'status': 'ReadyForPayment', 'acceptance': body});
        return (200, bookings.last);
      case ['PUT v1', 'checkouts', _, 'coupon']:
        if (!const {'AwaitingAcceptance', 'ReadyForPayment'}.contains(bookings.last['status'])) return refusedWith(409, 'coupon_change_not_allowed');
        final entered = (body['code'] as String?)?.trim().toUpperCase();
        if (entered != null && (bookings.last['currentRevision']! as Map)['points'] != null) return refusedWith(409, 'coupon_with_points');
        if (entered != null && entered != couponCode) return refusedWith(404, 'coupon_not_found');
        final next = ((bookings.last['currentRevision']! as Map)['number'] as int) + 1;
        bookings.last = entered == null ? booking(revision: next) : booking(total: 430.5, discount: 20, coupon: couponCode, revision: next);
        return (200, bookings.last);
      case ['GET v1', 'checkouts', _, 'add-ons']:
        if (bookings.isEmpty) return (404, {'code': 'checkout_not_found'});
        final revision = bookings.last['currentRevision']! as Map;
        final isOpen = revision['discount'] == 0;
        return (200, {'revisionNumber': revision['number'], 'currency': 'USD', 'esims': isOpen ? esimPackages : <Object>[], 'rides': isOpen ? rides : <Object>[], 'chosen': _addOnChoice});
      case ['PUT v1', 'checkouts', _, 'add-ons']:
        final revision = bookings.last['currentRevision']! as Map;
        if (body['revisionNumber'] != revision['number']) return refusedWith(409, 'checkout_revision_changed');
        if (areAddOnsGone) return refusedWith(409, 'add_on_unavailable');
        _addOnChoice = {'esimPackageId': body['esimPackageId'], 'rideValue': body['rideValue']};
        final (esim, ride) = (body['esimPackageId'] != null, body['rideValue'] as num?);
        bookings.last = withAddOns(booking(revision: (revision['number'] as int) + 1, total: 450.5 + (esim ? 6 : 0) + (ride ?? 0) * 1.5), esim: esim, ride: ride);
        return (200, bookings.last);
      case ['GET v1', 'checkouts', _, 'components', _, 'add-ons']:
        return (200, {'addOns': deliveredAddOns});
      case ['GET v1', 'checkouts', _, 'extras']:
        return (200, {
          'isOpen': extras.isNotEmpty, 'revisionNumber': 1, 'currency': 'AUD', 'chosen': chosenExtras,
          'travellers': extraTravellers,
          'segments': [for (final (from, to, number) in [('SYD', 'HBA', 'ZZ12'), ('HBA', 'SYD', 'ZZ13')]) {'origin': from, 'destination': to, 'number': number, 'departure': '2027-01-09T09:05:00'}],
          'extras': extras,
        });
      case ['PUT v1', 'checkouts', _, 'extras']:
        chosenExtras = (body['extras'] as List).cast();
        final next = ((bookings.last['currentRevision']! as Map)['number'] as int) + 1;
        num total = 450.5;
        final booked = [
          for (final chosen in chosenExtras)
            if (extras.firstWhere((extra) => extra['id'] == chosen['extraId']) case final extra) {
              ...chosen, 'category': extra['category'], 'name': extra['name'], 'seat': (extra['seat'] as Map?)?['number'], 'amount': extra['amount'], 'origin': 'SYD', 'destination': 'HBA',
            },
        ];
        for (final extra in booked) {
          total += (extra['amount']! as num) * (extra['quantity']! as int);
        }
        bookings.last = booking(product: 'Flight', revision: next, total: total);
        (((bookings.last['currentRevision']! as Map)['components'] as List).first as Map)['extras'] = booked;
        return (200, bookings.last);
      case ['GET v1', 'checkouts', _, 'points']:
        return (200, (bookings.last['currentRevision']! as Map)['couponCode'] != null ? noPoints('points_with_coupon') : usable);
      case ['PUT v1', 'checkouts', _, 'points']:
        return _changePoints(body);
      case ['POST v1', 'checkouts', _, 'payment-session']:
        if (bookings.last['status'] == 'AwaitingAcceptance') return refusedWith(409, 'checkout_not_ready_for_payment');
        if (bookings.last['status'] == 'ReadyForPayment') bookings.last.addAll({'status': 'PaymentPending', 'payments': [{'id': 'p1', 'status': 'ActionRequired'}]});
        return (200, {...bookings.last, 'paymentSession': {'paymentUrl': 'https://api.example.com/pay/secret'}});
      case ['GET v1', 'checkouts', _, 'components', _, 'extras']:
        return (200, laterExtras);
      case ['PUT v1', 'checkouts', _, 'components', _, 'extras']:
        final isNone = (body['extras'] as List).isEmpty;
        laterExtras = {
          ...laterExtras,
          'pending': isNone ? null : {
            'status': 'AwaitingPayment', 'total': 45.0, 'currency': 'AUD', 'paymentUrl': 'https://pay.example/later',
            'extras': [{'travellerId': 't1', 'name': 'Checked bag', 'seat': null, 'origin': 'SYD', 'destination': 'HBA', 'quantity': 1}],
          },
        };
        return (200, {'paymentUrl': isNone ? null : 'https://pay.example/later'});
      case ['GET v1', 'loyalty-programmes']:
        final query = asked.last.queryParameters['query']!;
        final kind = asked.last.queryParameters['kind'];
        return (200, [for (final programme in programmes) if (programme['name']!.toLowerCase().contains(query.toLowerCase()) && (kind ?? programme['kind']) == programme['kind']) programme]);
      case ['POST v1', 'travellers', final id, 'memberships']:
        final listed = programmes.where((programme) => programme['key'] == body['programmeKey']).firstOrNull;
        if (memberships.any((saved) => saved['travellerId'] == id && (saved['programme']! as Map)['key'] == listed?['key'])) return refused(409, 'membership_exists');
        memberships.add({
          'id': 'm${memberships.length + 1}', 'travellerId': id, 'programme': listed ?? {'key': null, 'kind': body['kind'], 'name': body['name']}, 'isRetired': false, 'number': body['number'],
        });
        return (200, memberships);
      case ['PUT v1', 'memberships', final id]:
        memberships = [for (final saved in memberships) saved['id'] == id ? {...saved, 'number': body['number']} : saved];
        return (200, memberships);
      case ['DELETE v1', 'memberships', final id]:
        memberships = [for (final saved in memberships) if (saved['id'] != id) saved];
        return (200, memberships);
      case ['GET v1', 'preferences']:
        return (200, preferences);
      case ['PUT v1', 'travellers', final id, 'preferences']:
        preferences = [
          for (final saved in preferences) if (saved['travellerId'] != id) saved,
          if (body['seat'] != null || body['meal'] != null || (body['room']! as List).isNotEmpty) {'travellerId': id, ...body},
        ];
        return (200, preferences);
      case ['GET v1', 'checkouts', _, 'components', _, 'programmes']:
        return (200, fittingProgrammes);
      case ['GET v1', 'checkouts', _, 'components', _, 'memberships']:
        return (200, bookedMemberships);
      case ['GET v1', 'checkouts', _, 'components', _, 'flight-requests']:
        return (200, flightRequests);
      case ['POST v1', 'checkouts', _, 'components', _, 'flight-requests']:
        final asked = flightRequests['requests']! as List;
        for (final id in body['flights']! as List) {
          asked.add({
            'id': 'q${asked.length + 1}', 'travellerId': body['travellerId'], 'flight': (flightRequests['flights']! as List).firstWhere((flight) => (flight as Map)['id'] == id),
            'kind': body['kind'], 'meal': body['meal'], 'note': body['note'], 'status': 'Requested', 'createdAt': '2027-01-01T00:00:00.000Z',
          });
        }
        return (200, flightRequests);
      case ['DELETE v1', 'checkouts', _, 'components', _, 'flight-requests', final id]:
        (flightRequests['requests']! as List).removeWhere((request) => (request as Map)['id'] == id);
        return (200, flightRequests);
      case ['GET v1', 'checkouts', _, 'components', _, 'requests']:
        return (200, stayRequests);
      case ['POST v1', 'checkouts', _, 'components', _, 'requests']:
        (stayRequests['requests']! as List).add(stayRequest('q${(stayRequests['requests']! as List).length + 1}', body['kind']! as String,
            room: body['roomNumber']! as int, time: body['arrivalTime'] as String?, note: body['note'] as String?, canWithdraw: bookings.last['status'] != 'Completed'));
        return (200, stayRequests);
      case ['DELETE v1', 'checkouts', _, 'components', _, 'requests', final id]:
        (stayRequests['requests']! as List).removeWhere((request) => (request as Map)['id'] == id);
        return (200, stayRequests);
      case ['GET v1', 'checkouts', _, 'components', _, 'stay-change']:
        return (200, stayChange);
      case ['GET v1', 'checkouts', _, 'components', _, 'stay-change', 'rooms']:
        return (200, changeRooms);
      case ['GET v1', 'checkouts', _, 'components', _, 'names']:
        return (200, {'names': guestNames, 'changes': nameChanges});
      case ['POST v1', 'checkouts', _, 'components', _, 'names']:
        final old = guestNames.firstWhere((name) => name['roomNumber'] == body['roomNumber']);
        if (old['givenName'] == body['givenName'] && old['familyName'] == body['familyName']) return (400, {'code': 'guest_name_unchanged'});
        Map<String, Object?> named(Map<String, Object?> from) => {'givenName': from['givenName'], 'familyName': from['familyName']};
        nameChanges.add({'id': 'n1', 'roomNumber': body['roomNumber'], 'from': named(old), 'to': named(body), 'status': 'Requested', 'createdAt': '2027-01-01T00:00:00.000Z'});
        return (200, {'names': guestNames, 'changes': nameChanges});
      case ['GET v1', 'checkouts', _, 'components', _, 'service-desk']:
        return (200, {'desk': serviceDesk, 'contacts': deskContacts});
      case ['POST v1', 'checkouts', _, 'components', _, 'service-desk', 'contacts']:
        if (isDeskDown) return (503, {'code': 'service_unavailable'});
        deskContacts.insert(0, {...body, 'contactedAt': '2027-01-02T00:00:00.000Z'});
        return (200, {'desk': serviceDesk, 'contacts': deskContacts});
      case ['GET v1', 'checkouts', _, 'components', _, 'ticket']:
        return (200, flightTicket);
      case ['POST v1', 'checkouts', _, 'components', _, 'ticket', 'email']:
        return (204, null);
      case ['GET v1', 'checkouts', _, 'components', _, 'arrival']:
        return (200, arrival);
      case ['GET v1', 'checkouts', _, 'components', _, 'hotel']:
        return hotel == null ? refused(404, 'hotel_details_not_found') : (200, hotel);
      case ['PUT v1', 'checkouts', _, 'components', _, 'cancellation-reminder']:
        final part = (bookings.last['components']! as List).first as Map;
        part['deadline'] = {...part['deadline'] as Map, 'isOn': body['isOn']};
        return (200, bookings.last);
      case ['GET v1', 'checkouts', _, 'components', _, 'cancellation-quote']:
        return (200, quote);
      case ['POST v1', 'checkouts', _, 'components', _, 'cancellation']:
        if (isCancellingSlow) {
          bookings.last = booking(status: 'Completed', cancellation: underWay(body['acceptedRefundAmount']));
          return (202, bookings.last);
        }
        bookings.last = booking(status: 'Cancelled', refund: {'currency': 'AUD', 'amount': body['acceptedRefundAmount'], 'paidAmount': null});
        return (200, bookings.last);
      case ['GET v1', 'checkouts', final id]:
        final found = bookings.where((booking) => booking['id'] == id).firstOrNull;
        return found == null ? refused(404, 'checkout_not_found') : (200, found);
      case ['GET v1', 'support', 'tickets']:
        return (200, tickets);
      case ['POST v1', 'support', 'tickets']:
        tickets.add(ticket(category: body['category'] as String, latest: body['message'] as String, booking: body['bookingReference'] as String?));
        return (201, tickets.last);
      case ['POST v1', 'support', 'tickets', _, 'messages']:
        if (tickets.last['lockedAt'] != null) return refused(409, 'ticket_locked');
        final isClosed = tickets.last['status'] == 'Closed';
        tickets.last.addAll({'status': 'WaitingOnSupport', 'rating': null, 'archivedAt': null});
        (tickets.last['messages']! as List).add({'id': 'm${(tickets.last['messages']! as List).length + 1}', 'authorType': 'Customer', 'body': body['body'], 'createdAt': '2027-01-02T00:00:00Z'});
        if (isClosed) (tickets.last['messages']! as List).add({'id': 'm${(tickets.last['messages']! as List).length + 1}', 'authorType': 'System', 'body': 'Ticket reopened.', 'createdAt': '2027-01-02T00:00:00Z'});
        return (200, tickets.last);
      case [_, 'support', 'tickets', _, final action] when const {'close', 'rating', 'archive', 'restore'}.contains(action):
        tickets.last.addAll(switch (action) {
          'close' => {'status': 'Closed'}, 'rating' => {'rating': body['stars']}, 'archive' => {'archivedAt': '2027-01-03T00:00:00Z'}, _ => {'archivedAt': null},
        });
        return (200, tickets.last);
      case ['GET v1', 'support', 'tickets', _]:
        return tickets.isEmpty ? refused(404, 'ticket_not_found') : (200, tickets.last);
    }
    if (call.startsWith('GET v1/trips/')) {
      final found = trips.where((trip) => call.endsWith('/${trip['id']}')).firstOrNull;
      return found == null ? refused(404, 'trip_not_found') : (200, found);
    }
    return refused(404, 'route_not_found');
  }
}
