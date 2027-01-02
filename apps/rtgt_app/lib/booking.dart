import 'dart:typed_data';

import 'api.dart';
import 'costs.dart';
import 'extras.dart';

typedef Json = Map<String, dynamic>;
DateTime? _moment(dynamic value) => value == null ? null : DateTime.parse(value as String);
double? _number(dynamic value) => (value as num?)?.toDouble();

class Place {
  Place.fromJson(Json json) : id = json['destinationId'] as String, name = json['name'] as String, region = json['region'] as String;

  final String id;
  final String name;
  final String region;
}

class Airport {
  Airport.fromJson(Json json) : code = json['iataCode'] as String, name = json['name'] as String, city = json['city'] as String;

  final String code;
  final String name;
  final String city;

  String get label => '${city.isEmpty ? name : city} ($code)';
}

class Country {
  Country.fromJson(Json json) : code = json['code'] as String, name = json['name'] as String;

  final String code;
  final String name;
}

class Money {
  const Money(this.currency, this.amount);

  final String currency;
  final double amount;
}

Money _priceOf(Json offer) {
  final price = offer['price'] as Json;
  return Money(price['returnedCurrency'] as String, _number(price['minimumTotal'])!);
}

class StayOffer {
  StayOffer.fromJson(Json json)
      : id = json['offerId'] as String, name = json['propertyName'] as String, room = json['roomName'] as String, board = json['rateName'] as String,
        price = _priceOf(json), isRefundable = json['refundable'] as bool, freeUntil = _moment(json['freeCancellationUntil']),
        freeUntilLocal = _moment(json['freeCancellationUntilLocal'] == null ? null : '${json['freeCancellationUntilLocal']}Z'),
        address = json['address'] as String?, image = json['imageUrl'] as String?, stars = _number(json['starRating']),
        score = _number(json['guestRating']), hasBreakfast = json['breakfastIncluded'] == true, payAtProperty = _number(json['payAtProperty'])!,
        usualPrice = _number(json['usualPrice']), promotions = [...(json['promotions'] as List? ?? const []).cast<String>()],
        perks = [for (final perk in json['perks'] as List? ?? const []) HotelPerk.fromJson(perk as Json)],
        amenities = {...(json['amenities'] as List? ?? const []).cast<String>()}, kilometres = _number(json['distanceKm']),
        steps = [
          for (final step in json['cancellationSteps'] as List? ?? const [])
            (from: _moment((step as Json)['from'])!, fromLocal: _moment(step['fromLocal'] == null ? null : '${step['fromLocal']}Z'), amount: _number(step['amount'])!),
        ],
        charges = [
          for (final charge in json['propertyCharges'] as List? ?? const [])
            (name: (charge as Json)['name'] as String?, amount: _number(charge['amount'])!, isDeposit: charge['isDeposit'] as bool),
        ];

  final String id;
  final String name;
  final String room;
  final String board;

  /// What the hotel is known to have. Nothing says that it lacks the others.
  final Set<String> amenities;

  /// From the middle of the place that was searched for.
  final double? kilometres;
  final Money price;
  final bool isRefundable;
  final DateTime? freeUntil;

  /// The hotel's clock at that moment. Held as UTC so that no daylight saving of the device's moves it.
  final DateTime? freeUntilLocal;
  final String? address;
  final String? image;
  final double? stars;
  final double? score;
  final bool hasBreakfast;
  final double payAtProperty;

  /// What the hotel asks for the same stay without its savings. Null when the price is the usual one.
  final double? usualPrice;
  final List<String> promotions;

  /// What the hotel gives with it. None of their value is in the price.
  final List<HotelPerk> perks;

  /// From when cancelling costs how much at the most, in the order of time. Empty when nobody says.
  final List<({DateTime from, DateTime? fromLocal, double amount})> steps;

  /// What the property collects. A deposit is no part of the price.
  final List<({String? name, double amount, bool isDeposit})> charges;
}

class HotelPerk {
  HotelPerk.fromJson(Json json)
      : name = json['name'] as String, isGuaranteed = json['isGuaranteed'] as bool, rooms = (json['rooms'] as List).cast<int>(),
        value = switch (json['value']) { final Json value => Money(value['currency'] as String, _number(value['amount'])!), _ => null };

  final String name;

  /// Not when the hotel only does it if it can.
  final bool isGuaranteed;

  /// Which of several rooms, from 1. Empty for the whole stay.
  final List<int> rooms;
  final Money? value;
}

/// What the airline plans to have on board. A kind that is not in [items] is not known, which is not the same as missing.
class Onboard {
  Onboard.fromJson(Json json)
      : aircraft = json['aircraft'] as String?, pitch = json['seatPitchInches'] as int?,
        items = {
          for (final item in json['items'] as List)
            (item as Json)['kind'] as String: (isAvailable: item['isAvailable'] as bool, isPaid: item['isPaid'] as bool?, options: [...(item['options'] as List).cast<String>()]),
        };

  final String? aircraft;

  /// In inches, from one seat to the same point of the next.
  final int? pitch;
  final Map<String, ({bool isAvailable, bool? isPaid, List<String> options})> items;
}

class Segment {
  Segment.fromJson(Json json)
      : origin = json['origin'] as String, destination = json['destination'] as String, flight = '${json['marketingCarrier']}${json['flightNumber']}',
        departure = _wall(json['departure'] as String), arrival = _wall(json['arrival'] as String),
        leavesAt = DateTime.parse(json['departure'] as String), landsAt = DateTime.parse(json['arrival'] as String),
        originName = json['originName'] as String?, destinationName = json['destinationName'] as String?, operatedBy = json['operatedBy'] as String?, cabin = json['cabin'] as String?, stopsAt = (json['stopsAt'] as List? ?? const []).cast<String>(),
        onboard = json['onboard'] == null ? null : Onboard.fromJson(json['onboard'] as Json);

  /// The clock at the airport, whatever the device's own time zone.
  static DateTime _wall(String time) => DateTime.parse(time.substring(0, 19));

  final String origin;
  final String destination;
  final String flight;
  final DateTime departure;
  final DateTime arrival;

  /// The same moments, comparable between time zones.
  final DateTime leavesAt;
  final DateTime landsAt;

  /// The airports' names, when the supplier gives them.
  final String? originName;
  final String? destinationName;

  /// The airline that flies it, when that is another one.
  final String? operatedBy;
  final Onboard? onboard;

  /// The flights of one fare can have different ones.
  final String? cabin;

  /// Airports where it lands on the way, under the same flight number.
  final List<String> stopsAt;

  Duration get length => landsAt.difference(leavesAt);
}

enum BagKind { checked, cabin, personal, other }

class Bag {
  const Bag(this.kind, this.pieces, this.weight);
  Bag.fromJson(Json json) : kind = BagKind.values.byName(json['kind'] as String), pieces = json['pieces'] as int, weight = _number(json['weightKg']);

  final BagKind kind;
  final int pieces;

  /// In kilograms.
  final double? weight;
}

/// Whether a fare can be refunded or changed, and the most that costs. Nulls are what the supplier does not say.
class FareRule {
  FareRule.fromJson(Json json)
      : isAllowed = json['allowed'] as bool?, isFree = json['isFree'] as bool,
        fee = json['fee'] == null ? null : Money((json['fee'] as Json)['currency'] as String, _number((json['fee'] as Json)['amount'])!);

  final bool? isAllowed;
  final bool isFree;
  final Money? fee;
}

class Fare {
  Fare.fromJson(Json json)
      : name = json['name'] as String, bags = [for (final bag in json['bags'] as List) Bag.fromJson(bag as Json)],
        refund = FareRule.fromJson(json['refund'] as Json), change = FareRule.fromJson(json['change'] as Json);

  final String name;
  final List<Bag> bags;
  final FareRule refund;
  final FareRule change;
}

/// Every flight there and back, and what the fare includes.
class FlightDetails {
  const FlightDetails({required this.carrier, required this.carrierCode, required this.legs, required this.fare});
  FlightDetails.fromJson(Json json)
      : carrier = json['carrierName'] as String, carrierCode = json['carrierCode'] as String,
        legs = [for (final way in json['ways'] as List) [for (final segment in way as List) Segment.fromJson(segment as Json)]],
        fare = json['fare'] == null ? null : Fare.fromJson(json['fare'] as Json);

  final String carrier;

  /// Its IATA code, such as "QF".
  final String carrierCode;

  /// The way there, and the way back when there is one.
  final List<List<Segment>> legs;
  final Fare? fare;

  /// From the first take-off to the last landing.
  static Duration lengthOf(List<Segment> leg) => leg.last.landsAt.difference(leg.first.leavesAt);
}

/// One price for the flights of a result, with what it includes.
class FareOffer {
  FareOffer.fromJson(Json json, this.cabins)
      : id = json['offerId'] as String, price = _priceOf(json), fare = Fare.fromJson(json['fare'] as Json), seatsLeft = json['seatsLeft'] as int?,
        perks = {for (final perk in json['perks'] as List? ?? const []) (perk as Json)['kind'] as String: perk['status'] as String};

  final String id;
  final Money price;
  final Fare fare;

  /// Nobody says more than 9.
  final int? seatsLeft;

  /// Such as "Lounge" and "Included". One that is missing is not known.
  final Map<String, String> perks;

  /// Of each flight, in order. Null when nobody says.
  final List<String?> cabins;
  bool get hasCheckedBag => fare.bags.any((bag) => bag.kind == BagKind.checked);
}

class FlightOffer {
  FlightOffer.fromJson(Json json)
      : this._(json, [
          FareOffer.fromJson(json, [for (final segment in json['segments'] as List) (segment as Json)['cabin'] as String?]),
          for (final other in json['otherFares'] as List? ?? const []) FareOffer.fromJson(other as Json, (other['cabins'] as List).cast<String?>()),
        ], 0);
  FlightOffer._(this._json, this.fares, this._shown) : flight = _detailsOf(_json, fares[_shown], isFound: _shown == 0);

  final Json _json;
  final int _shown;

  /// All that can be had for these flights, the one that was found first.
  final List<FareOffer> fares;
  final FlightDetails flight;

  /// The same flights with another of their fares.
  FlightOffer at(FareOffer fare) => FlightOffer._(_json, fares, fares.indexOf(fare));

  /// With its cheapest fare that is good enough, in the cabins that were found. Null when there is none.
  FlightOffer? cheapest(bool Function(FareOffer fare) isGood) {
    final good = fares.where((fare) => fare.cabins.join() == fares.first.cabins.join() && isGood(fare)).firstOrNull;
    return good == null ? null : at(good);
  }

  /// What is on board is only known for the fare that was found.
  static FlightDetails _detailsOf(Json json, FareOffer shown, {required bool isFound}) {
    final segments = [
      for (final (index, segment as Json) in (json['segments'] as List).indexed) Segment.fromJson(isFound ? segment : {...segment, 'cabin': shown.cabins[index], 'onboard': null}),
    ].iterator;
    return FlightDetails(
      carrier: json['carrierName'] as String? ?? json['marketingCarrier'] as String, carrierCode: json['marketingCarrier'] as String, fare: shown.fare,
      legs: [
        for (final count in json['segmentsPerLeg'] as List)
          [for (var taken = 0; taken < (count as int); taken++) if (segments.moveNext()) segments.current],
      ]);
  }

  FareOffer get shown => fares[_shown];
  String get id => shown.id;
  Money get price => shown.price;
  Fare get fare => shown.fare;
  int get stops => _json['stops'] as int;
  String get carrier => flight.carrier;
  List<List<Segment>> get legs => flight.legs;
  Duration get travelTime => legs.fold(Duration.zero, (sum, leg) => sum + FlightDetails.lengthOf(leg));
  bool get hasCheckedBag => shown.hasCheckedBag;
}

/// What a flight search was for.
typedef FlightAsk = ({String from, String to, DateTime leaves, DateTime? returns, int adults, int children, int infants, String cabin});

typedef RoomFor = ({int adults, int children});

/// The tickets of one kind for an activity, and the ages that they are for. Null where there is no limit.
typedef TicketsFor = ({String label, int? minAge, int? maxAge});

/// Somebody on a booking. Without a room on a flight, and on a stay booked before rooms were asked about.
typedef Guest = ({String name, int? room, bool isLead});

enum Product {
  stay, flight, activity;

  static Product of(Object? name) => switch (name) { 'Flight' => flight, 'Experience' => activity, _ => stay };
}

/// What the customer picked from the results, and who it was priced for.
class Choice {
  const Choice({required this.offerId, required this.product, required this.title, required this.price, required this.adults, this.children = 0, this.infants = 0, this.flight, this.isBoth = false, this.rooms = const [], this.tickets = const [], this.replaces});

  final String offerId;
  final Product product;
  final String title;
  final Money price;
  final int adults;
  final int children;
  final int infants;

  /// Null for a stay.
  final FlightDetails? flight;

  /// Part of a journey that books a stay, then a flight.
  final bool isBoth;

  /// Who each room of a stay was priced for. Empty for a flight.
  final List<RoomFor> rooms;

  /// What an activity was priced for, such as two adults.
  final List<TicketsFor> tickets;

  /// The booked stay that this one should take the place of.
  final String? replaces;

  bool get isFlight => product == Product.flight;
  bool get isStay => product == Product.stay;
  bool get isActivity => product == Product.activity;

  /// Whether the age of somebody decides which ticket is theirs. An adult's only does where adults have other tickets too, such as seniors.
  bool asksAge({required bool isMinor}) => tickets.any((ticket) => isMinor ? ticket.minAge != null || ticket.maxAge != null
      : (ticket.minAge ?? 0) > 18 || (ticket.maxAge ?? 0) >= 18 && ticket.maxAge! < 99);

  int get people => adults + children + infants;
}

/// Something that an organiser asks, once for the booking or for each person.
class Question {
  Question.fromJson(Json json)
      : id = json['questionId'] as String, isForEach = json['scope'] == 'participant', kind = json['kind'] as String, label = json['label'] as String,
        isRequired = json['isRequired'] as bool, maxLength = json['maxLength'] as int?,
        choices = {for (final choice in json['choices'] as List) (choice as Json)['value'] as String: choice['label'] as String};

  final String id;
  final bool isForEach;

  /// Anything but a date or a select is answered in words.
  final String kind;
  final String label;
  final bool isRequired;
  final int? maxLength;

  /// What to show for each value.
  final Map<String, String> choices;
}

enum BookingState {
  unfinished, unpaid, confirming, booked, cancelling, checking, failed, cancelled, expired;

  /// The customer has it, or may still get it, so it must not be booked again.
  bool get isStanding => const {unpaid, confirming, booked, cancelling, checking}.contains(this);
}

class Refund {
  Refund.fromJson(Json json)
      : currency = json['currency'] as String, amount = _number(json['amount']), paid = _number(json['paidAmount']);

  final String currency;
  final double? amount;
  final double? paid;
}

/// A cancellation that the airline or hotel has accepted and not finished, with what the customer agreed to get back. Nulls are not known yet.
typedef AgreedRefund = ({double? amount, String currency, bool isEstimate, num? points});

/// What became of the points that a payment took.
typedef BookedPoints = ({num returned, bool isReturning});

/// One stay, flight or activity, from the price the customer is shown to the finished booking.
class Booking {
  Booking.fromJson(Json json)
      : id = json['id'] as String, tripId = json['tripId'] as String, revision = json['currentRevision'] as Json,
        _itinerary = _part(json)['itinerary'] as Json?, componentId = _part(json)['id'] as String, product = Product.of(_part(json)['product']),
        refund = _part(json)['refund'] == null ? null : Refund.fromJson(_part(json)['refund'] as Json),
        paidPoints = switch (_part(json)['points']) {
          {'returned': final num returned, 'isReturning': final bool isReturning} => (returned: returned, isReturning: isReturning),
          _ => null,
        },
        agreedRefund = switch (_part(json)['cancellation']) {
          {'currency': final String currency, 'isEstimate': final bool isEstimate, 'refundAmount': final amount, 'pointsReturned': final num? points} => (amount: _number(amount), currency: currency, isEstimate: isEstimate, points: points),
          _ => null,
        },
        deadline = switch (_part(json)['deadline']) {
          {'remindAt': final String at, 'isOn': final bool isOn} => (remindAt: DateTime.parse(at), isOn: isOn),
          _ => null,
        },
        guests = [
          for (final person in json['travellers'] as List)
            (name: '${(person as Json)['givenName']} ${person['familyName']}', room: person['roomNumber'] as int?, isLead: person['isLead'] == true),
        ],
        names = {
          for (final person in json['travellers'] as List) (person as Json)['travellerId'] as String: '${person['givenName']} ${person['familyName']}',
        },
        rooms = {
          for (final person in json['travellers'] as List) if ((person as Json)['roomNumber'] case final int room) person['travellerId'] as String: room,
        },
        _sold = [for (final extra in _part(json)['extras'] as List? ?? const []) BookedExtra.fromJson(extra as Json)],
        costs = json['costs'] == null ? null : Costs.fromJson(json['costs'] as Json),
        state = _stateOf(json);

  static Json _part(Json json) => (json['components'] as List).first as Json;

  static BookingState _stateOf(Json json) {
    final payments = json['payments'] as List;
    return switch (json['status']) {
      'AwaitingAcceptance' || 'ReadyForPayment' => BookingState.unfinished,
      'PaymentPending' => payments.isNotEmpty && (payments.last as Json)['status'] == 'ActionRequired' ? BookingState.unpaid : BookingState.confirming,
      'BookingPending' => BookingState.confirming,
      'Completed' => _part(json)['cancellation'] == null ? BookingState.booked : BookingState.cancelling,
      'Failed' => BookingState.failed,
      'Cancelled' => BookingState.cancelled,
      'Expired' => BookingState.expired,
      _ => BookingState.checking,
    };
  }

  final String id;
  final String tripId;
  final Json revision;
  final Json? _itinerary;
  final String componentId;
  final Product product;
  bool get isFlight => product == Product.flight;
  bool get isStay => product == Product.stay;
  bool get isActivity => product == Product.activity;
  final Refund? refund;

  /// Null unless a cancellation is under way.
  final AgreedRefund? agreedRefund;

  /// The email before free cancellation ends, which can be asked for until it would go out. Null when there is no such moment.
  final ({DateTime remindAt, bool isOn})? deadline;

  /// Null without any, and until payment opens.
  final BookedPoints? paidPoints;
  final List<Guest> guests;
  final BookingState state;

  /// Names by the travellers' IDs.
  final Map<String, String> names;

  /// Who sleeps where, when a stay has more than one room.
  final Map<String, int> rooms;

  List<String> get travellers => [for (final guest in guests) guest.name];

  Json get _chosen => (revision['components'] as List).first as Json;

  final List<BookedExtra> _sold;

  /// Seats and bags in the price, and what became of each once it was paid for.
  List<BookedExtra> get extras => _sold.isNotEmpty ? _sold : [for (final extra in _chosen['extras'] as List? ?? const []) BookedExtra.fromJson(extra as Json)];

  /// What is in the price of a stay besides the stay: esim, ride.
  Set<String> get addOns => {for (final each in _chosen['addOns'] as List? ?? const []) (each as Json)['kind'] as String};

  /// Which travel documents the airline takes. Null when it needs none.
  ({bool isRequired, List<String> types})? get documents => switch (_chosen['passengerRules']) {
        {'document': final String need, 'documentTypes': final List types} when need != 'NotNeeded' && types.isNotEmpty => (isRequired: need == 'Required', types: types.cast()),
        _ => null,
      };

  /// What the organiser of an activity wants to know before it books.
  List<Question> get questions => switch (_chosen['experience']) {
        {'questions': final List asked} => [for (final question in asked) Question.fromJson(question as Json)], _ => const [],
      };

  /// What to show: the booking as the airline or hotel has changed it since, or else as it was accepted.
  Json get _shown => _itinerary ?? _chosen;

  /// The hotel, or the airline and route. Null for bookings made before the details were kept, which have only [detail].
  String? get title => _shown['title'] as String?;
  List<({String kind, String label, List<String> values, bool isLong})> get lines =>
      [for (final line in _shown['lines'] as List? ?? const []) (kind: (line as Json)['kind'] as String? ?? 'terms', label: line['label'] as String, values: (line['values'] as List).cast<String>(), isLong: line['isLong'] == true)];
  late final FlightDetails? flight = _shown['flight'] == null ? null : FlightDetails.fromJson(_shown['flight'] as Json);
  String get detail => _chosen['productDetail'] as String;
  int get number => revision['number'] as int;

  /// Null in answers from before the API said so.
  final Costs? costs;

  /// Another one means other conditions.
  String get termsHash => revision['termsHash'] as String;
  Money _money(dynamic amount) => Money(revision['currency'] as String, _number(amount)!);
  Money get total => _money(revision['total']);

  /// What the property collects on arrival, on top of [total]. Null when that is nothing, or not known.
  Money? get atProperty => (_number(_chosen['payAtProperty']) ?? 0) > 0 ? _money(_chosen['payAtProperty']) : null;

  /// Before the discount.
  Money get price => _money(revision['price']);

  /// What a coupon or [points] take off. Null without either.
  Money? get discount => (_number(revision['discount']) ?? 0) > 0 ? _money(revision['discount']) : null;
  String? get couponCode => revision['couponCode'] as String?;

  /// How many are used for this price. Null without any.
  int? get points => switch (revision['points']) { final int points => points, _ => null };
}

extension RefusedBooking on ApiFailure {
  /// The booking as the API has it, when the refusal says.
  Booking? get booking => switch (details['checkout']) { final Json json => Booking.fromJson(json), _ => null };
}

/// What these bookings come to with what was bought later, in each currency they were priced in.
List<Money> totalOf(Iterable<Booking> bookings) => sumOf([
      for (final Booking(:total, :costs) in bookings) ...[total, for (final (item: _, :amount) in costs?.later ?? const <CostItem>[]) amount],
    ]);

/// What a hotel says about itself. Any part may be missing. Times are on a 24-hour clock at the hotel.
class Hotel {
  Hotel.fromJson(Json json)
      : address = json['address'] as String?, phone = json['phone'] as String?, email = json['email'] as String?,
        checkInFrom = json['checkInFrom'] as String?, checkInUntil = json['checkInUntil'] as String?, checkOutBy = json['checkOutBy'] as String?,
        overview = _texts(json['overview']), notes = _texts(json['notes']), facilities = _texts(json['facilities']);

  static List<String> _texts(dynamic list) => (list as List).cast<String>();

  final String? address;
  final String? phone;
  final String? email;
  final String? checkInFrom;
  final String? checkInUntil;
  final String? checkOutBy;
  final List<String> overview;

  /// Deposits, fees and rules.
  final List<String> notes;
  final List<String> facilities;

  bool get isEmpty => [address, phone, email, checkInFrom, checkOutBy].every((part) => part == null) && overview.isEmpty && notes.isEmpty && facilities.isEmpty;
}

typedef AirlineReference = ({String airline, String reference, List<String> flights, String? name, Uri? page});

/// A flight that has not left, with the page of the airline that flies it. Without one, we help.
typedef CheckInLink = ({String flight, String? airline, Uri? page});
typedef FlightChange = ({DateTime seen, List<Segment> before, List<Segment> after});

/// What a traveller takes to the airport. With a surname a reference opens the booking, so it is only ever shown on the booking's own page.
class Ticket {
  Ticket.fromJson(Json json)
      : reference = json['bookingReference'] as String?, issued = _moment(json['ticketedAt']),
        airlines = [
          for (final each in (json['airlineReferences'] as List).cast<Json>())
            (
              airline: each['airline'] as String, reference: each['reference'] as String, flights: (each['flights'] as List).cast<String>(),
              name: each['airlineName'] as String?, page: _airlinePage(each['manageUrl']),
            ),
        ],
        checkIns = [
          for (final each in (json['checkIns'] as List? ?? const []).cast<Json>()) (flight: each['flight'] as String, airline: each['airlineName'] as String?, page: _airlinePage(each['url'])),
        ],
        changes = [
          for (final each in (json['changes'] as List).cast<Json>()) (seen: _moment(each['observedAt'])!, before: _flights(each['before']), after: _flights(each['after'])),
        ];

  /// Only a page that carries nothing with it is opened.
  static Uri? _airlinePage(Object? address) {
    final page = address is String ? Uri.tryParse(address) : null;
    return page != null && page.isScheme('https') && page.host.contains('.') && page.userInfo.isEmpty && !page.hasQuery && !page.hasFragment ? page : null;
  }

  static List<Segment> _flights(Object? flights) =>
      [for (final flight in (flights! as List).cast<Json>()) Segment.fromJson({...flight, 'marketingCarrier': '', 'flightNumber': flight['flight']})];

  /// Ours. Airlines do not know it.
  final String? reference;

  /// Null when nobody says, which does not mean that there is no ticket.
  final DateTime? issued;
  final List<AirlineReference> airlines;
  final List<CheckInLink> checkIns;

  /// The latest first, each with only the flights that are not as they were.
  final List<FlightChange> changes;
}

/// What a guest takes to the hotel.
class Arrival {
  Arrival.fromJson(Json json)
      : number = json['confirmationNumber'] as String?, hasReceipt = json['hasReceipt'] as bool, notes = json['notes'] == null ? null : ArrivalNotes.fromJson(json['notes'] as Json);

  /// The hotel's own number for the stay.
  final String? number;
  final ArrivalNotes? notes;
  final bool hasReceipt;
}

/// What the hotel wrote to its guest. It may hold door codes, so it is only ever shown on the booking's own page.
class ArrivalNotes {
  ArrivalNotes.fromJson(Json json)
      : instructions = Hotel._texts(json['instructions']), needsId = json['needsId'] as bool, contactFirst = json['contactFirst'] as bool,
        tellArrivalTime = json['tellArrivalTime'] as bool, phones = Hotel._texts(json['phones']), email = json['email'] as String?;

  final List<String> instructions;
  final bool needsId;
  final bool contactFirst;
  final bool tellArrivalTime;
  final List<String> phones;
  final String? email;
}

class HotelRoom {
  HotelRoom.fromJson(Json json)
      : name = json['name'] as String, description = Hotel._texts(json['description']), photos = Hotel._texts(json['photos']), beds = Hotel._texts(json['beds']),
        squareMetres = json['squareMetres'] as int?, sleeps = json['sleeps'] as int?, facilities = Hotel._texts(json['facilities']),
        offers = [for (final offer in json['offers'] as List) StayOffer.fromJson(offer as Json)];

  final String name;
  final List<String> description;
  final List<String> photos;
  final List<String> beds;
  final int? squareMetres;
  final int? sleeps;
  final List<String> facilities;

  /// Cheapest first.
  final List<StayOffer> offers;
}

class HotelReview {
  HotelReview.fromJson(Json json)
      : name = json['name'] as String?, date = _moment(json['date']), score = _number(json['score']), headline = json['headline'] as String?,
        liked = json['liked'] as String?, disliked = json['disliked'] as String?;

  final String? name;
  final DateTime? date;
  final double? score;
  final String? headline;
  final String? liked;
  final String? disliked;
}

/// A hotel with every room it has for some dates and people.
class HotelDetails {
  HotelDetails.fromJson(Json json) : this._(json, json['hotel'] as Json);
  HotelDetails._(Json json, Json profile)
      : hotel = Hotel.fromJson(profile), name = profile['name'] as String, stars = _number(profile['starRating']), score = _number(profile['guestRating']),
        reviewCount = profile['reviewCount'] as int?, photos = Hotel._texts(profile['photos']),
        checkIn = DateTime.parse(json['checkIn'] as String), checkOut = DateTime.parse(json['checkOut'] as String),
        adults = json['adults'] as int, children = json['children'] as int, roomCount = json['roomCount'] as int,
        occupancies = [for (final room in json['occupancies'] as List) (adults: (room as Json)['adults'] as int, children: (room['childAges'] as List).length)],
        rooms = [for (final room in json['rooms'] as List) HotelRoom.fromJson(room as Json)],
        reviews = [for (final review in json['reviews'] as List) HotelReview.fromJson(review as Json)];

  final Hotel hotel;
  final String name;
  final double? stars;
  final double? score;
  final int? reviewCount;
  final List<String> photos;
  final DateTime checkIn;
  final DateTime checkOut;
  final int adults;
  final int children;

  /// Every price is for this many rooms together.
  final int roomCount;

  /// Who each of them was priced for.
  final List<RoomFor> occupancies;
  final List<HotelRoom> rooms;
  final List<HotelReview> reviews;
}

/// A discount that only this customer can use.
class Coupon {
  Coupon.fromJson(Json json) : this._(json, json['currency'] as String);
  Coupon._(Json json, String currency)
      : code = json['code'] as String, terms = json['terms'] as String, lastDay = DateTime.parse(json['endsOn'] as String),
        minimumSpend = Money(currency, _number(json['minimumSpend'])!), percentage = json['kind'] == 'percentage' ? _number(json['value']) : null,
        most = Money(currency, _number(json['kind'] == 'percentage' ? json['maximumDiscount'] : json['value'])!);

  final String code;

  /// Of the price. Null when the coupon takes off a fixed amount.
  final double? percentage;

  /// The fixed amount, or the most that the percentage takes off.
  final Money most;
  final Money minimumSpend;
  final DateTime lastDay;
  final String terms;
}

class CancellationQuote {
  CancellationQuote.fromJson(Json json)
      : canCancel = json['canCancel'] as bool, isEstimate = json['isEstimate'] as bool, refund = _number(json['refundAmount']),
        fee = _number(json['cancellationFee']), currency = json['currency'] as String?, points = json['pointsReturned'] as num?,
        isAirlineChange = json['isAirlineChange'] as bool? ?? false,
        serviceFee = switch (json['serviceFee']) { final Json fee => Money(fee['currency'] as String, _number(fee['amount'])!), _ => null };

  final bool canCancel;
  final bool isEstimate;
  final double? refund;
  final double? fee;
  final String? currency;

  /// Those that would come back. Null while that is not known.
  final num? points;

  /// The airline changed the flights, so more may be owed than for a wish of the customer's own.
  final bool isAirlineChange;

  /// What the supplier may charge the customer itself.
  final Money? serviceFee;
}

class Message {
  Message.fromJson(Json json)
      : id = json['id'] as String, body = json['body'] as String, isOurs = json['authorType'] == 'Support', isFromSystem = json['authorType'] == 'System', at = _moment(json['createdAt'])!;

  final String id;
  final String body;
  final bool isOurs;
  final bool isFromSystem;
  final DateTime at;
}

class Attachment {
  Attachment.fromJson(Json json)
      : id = json['id'] as String, messageId = json['messageId'] as String, name = json['originalFileName'] as String, size = json['sizeBytes'] as int;

  final String id;
  final String messageId;
  final String name;
  final int size;
}

class HelpRequest {
  HelpRequest.fromJson(Json json)
      : id = json['id'] as String, category = json['category'] as String, status = json['status'] as String, updated = _moment(json['updatedAt'])!,
        latest = json['latestMessage'] as String? ?? '', rating = json['rating'] as int?, isArchived = json['archivedAt'] != null, isLocked = json['lockedAt'] != null,
        bookingId = json['bookingReference'] as String?,
        messages = [for (final message in json['messages'] as List? ?? const []) Message.fromJson(message as Json)],
        files = [for (final file in json['attachments'] as List? ?? const []) Attachment.fromJson(file as Json)];

  final String id;
  final String category;
  final String status;
  final DateTime updated;
  final List<Message> messages;
  final List<Attachment> files;

  /// The customer's newest message. A note from the system can come after it, such as when a request is reopened.
  Message get newestOwnMessage => messages.lastWhere((message) => !message.isOurs && !message.isFromSystem);

  /// The start of the newest message. Only the list has it.
  final String latest;
  final int? rating;
  final bool isArchived;

  /// Closed, and past taking more messages or files.
  final bool isLocked;
  final String? bookingId;
}

extension BookingApi on Api {
  static const market = {'requestedCurrency': 'AUD', 'pointOfSale': 'AU'};

  Future<List<T>> _list<T>(String path, T Function(Json) read) async => [for (final item in await get(path) as List) read(item as Json)];
  static List<T> _offers<T>(dynamic answer, T Function(Json) read) => [for (final offer in (answer as Json)['offers'] as List) read(offer as Json)];

  Future<List<Place>> places(String query) => _list('v1/search/destinations?query=${Uri.encodeQueryComponent(query)}', Place.fromJson);
  Future<List<Airport>> airports(String query) => _list('v1/search/airports?query=${Uri.encodeQueryComponent(query)}', Airport.fromJson);
  Future<List<Country>> countries(String locale) => _list('v1/countries?locale=$locale', Country.fromJson);

  Future<List<StayOffer>> searchStays({
    required String destination, String? placeId, required DateTime from, required DateTime to, required int adults, required List<int> childAges, required int rooms,
  }) async => _offers(await post('v1/search/hotels', {
        'destination': destination, 'destinationId': placeId, 'checkIn': dayOf(from), 'checkOut': dayOf(to), 'adults': adults, 'childAges': childAges,
        'rooms': rooms, ...market,
      }), StayOffer.fromJson);

  /// The hotel behind one of the offers above, with its other rooms.
  Future<HotelDetails> hotelPage(String offerId, String locale) async => HotelDetails.fromJson(await get('v1/search/hotels/$offerId?locale=$locale') as Json);

  Json flightSearch(FlightAsk ask) => {
        'legs': [
          {'origin': ask.from, 'destination': ask.to, 'departureDate': dayOf(ask.leaves)},
          if (ask.returns case final day?) {'origin': ask.to, 'destination': ask.from, 'departureDate': dayOf(day)},
        ],
        'adults': ask.adults, 'children': ask.children, 'infants': ask.infants, 'cabinClass': ask.cabin, ...market,
      };
  Future<List<FlightOffer>> searchFlights(FlightAsk ask) async => _offers(await post('v1/search/flights', flightSearch(ask)), FlightOffer.fromJson);

  Future<List<Booking>> bookings(String tripId) => _list('v1/checkouts?tripId=$tripId', Booking.fromJson);
  Future<Booking> booking(String id) async => Booking.fromJson(await get('v1/checkouts/$id') as Json);

  Future<Booking> startBooking(String tripId, String offerId, Iterable<Json> travellers, {String? replaces}) async => Booking.fromJson(await postOnce('v1/checkouts', {
        'tripId': tripId, 'offerIds': [offerId], 'travellerAssignments': [...travellers], 'replacesComponentId': ?replaces,
      }) as Json);

  Future<List<Coupon>> coupons() => _list('v1/me/coupons', Coupon.fromJson);

  /// Takes the coupon off when [code] is null.
  Future<Booking> changeCoupon(Booking booking, String? code) async =>
      Booking.fromJson(await putOnce('v1/checkouts/${booking.id}/coupon', {'code': code}) as Json);

  Future<void> acceptPrice(Booking booking) => postOnce('v1/checkouts/${booking.id}/acceptance', {
        'revisionNumber': booking.revision['number'], 'acceptedTotal': booking.revision['total'], 'currency': booking.revision['currency'],
        'termsHash': booking.termsHash, 'policyVersion': 'checkout-v1',
      });

  /// Returns the address of the payment page, and the booking it is for. Without [details], the page that is already open.
  Future<({Uri page, Booking booking})> paymentPage(String bookingId, [Map<String, Object?> details = const {}]) async {
    final answer = await postOnce('v1/checkouts/$bookingId/payment-session', details) as Json;
    final page = (answer['paymentSession'] as Json?)?['paymentUrl'] as String?;
    if (page == null) throw const ApiFailure(202, 'supplier_unavailable');
    return (page: Uri.parse(page), booking: Booking.fromJson(answer));
  }

  String _part(Booking booking) => 'v1/checkouts/${booking.id}/components/${booking.componentId}';
  Future<Hotel> bookedHotel(Booking booking) async => Hotel.fromJson(await get('${_part(booking)}/hotel') as Json);
  Future<Ticket> ticket(Booking booking) async => Ticket.fromJson(await get('${_part(booking)}/ticket') as Json);
  Future<void> emailItinerary(Booking booking) => postOnce('${_part(booking)}/ticket/email');
  Future<Arrival> arrival(Booking booking) async => Arrival.fromJson(await get('${_part(booking)}/arrival') as Json);

  /// Where the browser downloads the receipt from.
  Uri receiptAddress(Booking booking) => base.resolve('/api/${_part(booking)}/receipt');
  Future<CancellationQuote> quoteCancellation(Booking booking) async =>
      CancellationQuote.fromJson(await get('${_part(booking)}/cancellation-quote') as Json);
  Future<Booking> cancelBooking(Booking booking, double? refund) async =>
      Booking.fromJson(await postOnce('${_part(booking)}/cancellation', {'acceptedRefundAmount': refund}) as Json);

  Future<Booking> remindOfDeadline(Booking booking, {required bool isOn}) async =>
      Booking.fromJson(await put('${_part(booking)}/cancellation-reminder', {'isOn': isOn}) as Json);

  Future<List<HelpRequest>> helpRequests() => _list('v1/support/tickets', HelpRequest.fromJson);
  Future<HelpRequest> helpRequest(String id) async => HelpRequest.fromJson(await get('v1/support/tickets/$id') as Json);
  Future<HelpRequest> askForHelp({required String name, required String category, required String message, String? bookingId}) async =>
      HelpRequest.fromJson(await post('v1/support/tickets', {
        'contactName': name, 'category': category, 'message': message, 'bookingReference': bookingId,
      }) as Json);
  Future<void> addFile(String id, String messageId, String name, Uint8List bytes) =>
      upload('v1/support/tickets/$id/messages/$messageId/attachments', name, bytes);

  /// Where the browser downloads a file from.
  Uri fileAddress(String id, String fileId) => base.resolve('/api/v1/support/tickets/$id/attachments/$fileId/download');

  /// [action] is close, archive or restore.
  Future<HelpRequest> changeRequest(String id, String action) async => HelpRequest.fromJson(await post('v1/support/tickets/$id/$action') as Json);
  Future<HelpRequest> rateRequest(String id, int stars) async =>
      HelpRequest.fromJson(await put('v1/support/tickets/$id/rating', {'stars': stars}) as Json);
  Future<HelpRequest> addMessage(String id, String message) async =>
      HelpRequest.fromJson(await post('v1/support/tickets/$id/messages', {'body': message}) as Json);
}
