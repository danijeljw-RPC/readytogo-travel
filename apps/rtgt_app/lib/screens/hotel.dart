import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../booking.dart';
import '../hotel_view.dart';
import '../photos.dart';
import '../theme.dart';
import '../widgets.dart';

/// One hotel from the results: its pictures, every room it has for those dates, and what guests say.
class HotelPage extends StatelessWidget {
  const HotelPage({super.key, required this.tripId, required this.offerId, this.isBoth = false});

  final String tripId;
  final String offerId;
  final bool isBoth;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        BackLink(context.texts.back, () => context.canPop() ? context.pop() : context.go('/trips/$tripId/stays${isBoth ? '?$bothParameter' : ''}')), const SizedBox(height: 12),
        if (isBoth) const JourneyStep(isFlight: false),
        Loaded(
          load: () => context.session.api.hotelPage(offerId, context.session.language.code),
          builder: (context, found, _) => _Hotel(found, tripId: tripId, isBoth: isBoth),
        ),
      ]);
}

class _Hotel extends StatelessWidget {
  const _Hotel(this.found, {required this.tripId, required this.isBoth});

  final HotelDetails found;
  final String tripId;
  final bool isBoth;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final HotelDetails(:hotel, :name, :stars, :score, :reviewCount, :photos, :rooms, :reviews) = found;
    final facts = [
      if (stars != null && stars > 0) texts.stars(stars.floor()), if (score != null && score > 0) texts.guestScore('$score'),
      if (reviewCount != null && reviewCount > 0) texts.reviewCount(reviewCount),
    ];
    void choose(StayOffer offer) => context.push('/trips/$tripId/checkout',
        extra: Choice(offerId: offer.id, product: Product.stay, title: name, price: offer.price, adults: found.adults, children: found.children, isBoth: isBoth, rooms: found.occupancies));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Heading(asWritten(context, name), style: context.isWide ? context.type.displaySmall : null),
      if (facts.isNotEmpty) Text(facts.join(' · '), style: context.font(17, color: Brand.muted)),
      const SizedBox(height: 16),
      if (photos.isNotEmpty) ...[PhotoWall(photos), const SizedBox(height: 28)],
      Heading(texts.rooms, style: context.type.headlineSmall),
      Text('${tripDates(context, found.checkIn, found.checkOut)} · ${[texts.adultCount(found.adults), if (found.children > 0) texts.childCount(found.children), if (found.roomCount > 1) texts.roomCount(found.roomCount)].join(', ')}',
          style: context.font(17, color: Brand.muted)),
      const SizedBox(height: 14),
      if (rooms.isEmpty) Panel(child: SizedBox(width: double.infinity, child: Text(texts.noRooms, style: context.type.titleMedium))),
      for (final room in rooms) Padding(padding: const EdgeInsets.only(bottom: 16), child: _RoomCard(room, onChoose: choose)),
      if (!hotel.isEmpty) ...[const SizedBox(height: 4), Panel(child: SizedBox(width: double.infinity, child: HotelView(hotel)))],
      if (reviews.isNotEmpty) ...[
        const SizedBox(height: 28),
        Folded(texts.guestReviews, style: context.type.headlineSmall, shown: 3, [for (final review in reviews) _ReviewCard(review)]),
      ],
    ]);
  }
}

class _RoomCard extends StatelessWidget {
  const _RoomCard(this.room, {required this.onChoose});

  final HotelRoom room;
  final ValueChanged<StayOffer> onChoose;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final facts = [
      ...room.beds, if (room.squareMetres case final size?) '$size m²', if (room.sleeps case final sleeps?) texts.sleeps(sleeps),
    ];
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
      Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Heading(asWritten(context, room.name), style: context.type.titleLarge),
        if (facts.isNotEmpty) Text([for (final fact in facts) ownDirection(context, fact)].join(' · '), style: context.font(16, color: Brand.muted)),
      ]),
      for (final paragraph in room.description) Text(ownDirection(context, paragraph), style: context.font(16)),
      if (room.facilities.isNotEmpty) Folded(texts.facilities, shown: 6, columnWidth: 170, [for (final facility in room.facilities) TickedLine(facility)]),
    ]);
    final picture = room.photos.isEmpty ? null : PhotoStack(room.photos);
    return Panel(
      padding: EdgeInsets.zero,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (picture != null && !context.isWide) SizedBox(height: 200, child: picture),
        Padding(
          padding: EdgeInsets.all(context.isWide ? 20 : 18),
          child: picture != null && context.isWide
              ? Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 20, children: [
                  SizedBox(width: 300, height: 210, child: ClipRRect(borderRadius: BorderRadius.circular(12), child: picture)), Expanded(child: words),
                ])
              : words,
        ),
        for (final offer in room.offers) ...[
          const Divider(height: 1),
          Padding(padding: EdgeInsets.symmetric(horizontal: context.isWide ? 20 : 18, vertical: 14), child: _RateRow(offer, room: room.name, onChoose: () => onChoose(offer))),
        ],
      ]),
    );
  }
}

/// One price for a room, and what comes with it.
class _RateRow extends StatelessWidget {
  const _RateRow(this.offer, {required this.room, required this.onChoose});

  final StayOffer offer;
  final String room;
  final VoidCallback onChoose;

  @override
  Widget build(BuildContext context) {
    final board = boardText(context, offer);
    final name = [
      ownDirection(context, room), board ?? context.texts.breakfastIncluded, cancellationText(context, offer, withTime: true), ...conditionTexts(context, offer), moneyText(context, offer.price),
      for (final perk in offer.perks) perkText(context, perk),
      if (offer.usualPrice case final usual?) context.texts.usualPrice(moneyText(context, Money(offer.price.currency, usual))),
    ].join(', ');
    return Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
      if (board != null) Text(board, style: context.font(17, weight: 650)),
      StayTags(offer, withTime: true),
      PriceRow(offer.price, name: name, action: context.texts.choose, onChoose: onChoose, usual: offer.usualPrice, promotions: offer.promotions),
    ]);
  }
}

class _ReviewCard extends StatelessWidget {
  const _ReviewCard(this.review);

  final HotelReview review;

  @override
  Widget build(BuildContext context) {
    final texts = context.texts;
    final HotelReview(:name, :date, :score, :headline, :liked, :disliked) = review;
    Widget part(IconData icon, String label, Color color, String words) => Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 10, children: [
          Padding(padding: const EdgeInsets.only(top: 3), child: Icon(icon, size: 20, color: color, semanticLabel: label)), Expanded(child: Text(ownDirection(context, words))),
        ]);
    return Panel(
      child: SizedBox(
        width: double.infinity,
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 8, children: [
          Text([?name, if (date != null) dateText(context, date), if (score != null) texts.guestScore(scoreText(score))].join(' · '), style: context.font(16, color: Brand.muted)),
          if (headline != null) Text(ownDirection(context, headline), style: context.type.titleMedium),
          if (liked != null) part(Icons.thumb_up_outlined, texts.liked, Brand.ok, liked),
          if (disliked != null) part(Icons.thumb_down_outlined, texts.disliked, Brand.muted, disliked),
        ]),
      ),
    );
  }
}
