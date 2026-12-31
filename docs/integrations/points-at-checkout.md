<!-- markdownlint-disable MD013 -->

# Points At Checkout: Supplier Research

Can customers spend RTGT travel points on a booking, and who would pay for it? Research for [#116](https://github.com/danijeljw-RPC/readytogo-travel/issues/116), last checked on 2027-01-01. Points for part of a Nuitée hotel, through a voucher, are built and switched off: see [Travel Points](../operations/points.md#points-at-checkout). Nothing else here is built.

## Decision

The product owner decided on 2027-01-01 that Nuitée may charge our account card for vouchers, both for exchanged points and for goodwill coupons. The [plan](../superpowers/plans/2027-01-01-points-for-vouchers.md) follows from that. The recommendation below was written before, and the column "Under #150" shows the rule without this exception.

## Answer

Not through vouchers under the present launch rules, and possibly for Nuitée hotels in another way.

- **Vouchers charge us.** Nuitée takes the discount from the credit card on our own account. [#150](https://github.com/danijeljw-RPC/readytogo-travel/issues/150) forbids that. It is just as true of [goodwill coupons](../operations/coupons.md).
- **A lower commission charges nobody.** The commission can be set for each search. Points could then be spent up to what we would have earned on the booking, and we would get less instead of paying something.
- **No other supplier can do it without our money going first.**

## By Supplier

| Supplier and product | Way to give a discount | Who pays | Under #150 | Evidence |
| --- | --- | --- | --- | --- |
| Nuitée hotels | Voucher at the hold | Our account's credit card | Forbidden | [Guide](https://docs.nuitee.com/docs/vouchers-api-guide), [sandbox](liteapi-nuitee-connect.md) |
| Nuitée hotels | Lower `margin` at the search | Our commission | Allowed, if Nuitée confirms it in writing | [Guide](https://docs.nuitee.com/docs/revenue-management-and-commission), sandbox below |
| Nuitée flights | Voucher at the booking | Our account's credit card | Forbidden | Guide only, not tried |
| Nuitée flights | Lower commission | Unknown | Unknown | None found |
| Nuitée experiences | Voucher at the hold | Our account's credit card | Forbidden | Guide only, not tried |
| Duffel flights | None. The payment has to match the offer's price. | Our prepaid balance, for the whole ticket | Forbidden | [Payments](https://duffel.com/docs/api/payments), [guide](https://duffel.com/docs/guides/getting-started-with-flights) |
| Duffel flights, customer's card | None. The customer pays the airline. | Nobody | Not possible | [Guide](https://duffel.com/docs/guides/paying-with-customer-cards) |
| eSIM Go | None found | Our prepaid balance, for the whole order | Forbidden | [Guide](https://docs.esim-go.com/guides/balance/) |

Anything unknown stays unavailable, in the app and on the server. Points can still be earned where they cannot be spent.

## Lower Commission, In The Sandbox

One hotel room in Melbourne for two nights, searched with different values of `margin`. Holds only, nothing was booked.

| `margin` | Price | Our commission | Hold |
| --- | --- | --- | --- |
| None sent (the account's setting) | AUD 845.93 | AUD 16.57 | Not tried |
| 10 | AUD 912.28 | AUD 82.92 | Same price |
| 2.5 | AUD 850.00 | AUD 20.64 | Same price |
| 0 | AUD 829.35 | AUD 0.00 | Refused with code 2001: the supplier's price was above the locked one |
| -5 | AUD 787.79 | AUD -41.57 | Not tried |

What follows from it:

- **There is little to spend.** The sandbox account earns 2% now, and the earning rule we tested gives back 2% as points. There is nothing left for a discount until we earn more on a booking ([#160](https://github.com/danijeljw-RPC/readytogo-travel/issues/160)). At 10%, this room had about AUD 83 to give.
- **The commission must never go below zero.** The search accepts it, and we would owe the difference. The limit has to be on our server.
- **Leave a small margin.** At zero, a change of one cent at the supplier stops the hold.
- **The price is fixed at the search.** Spending points means searching again for the same room, and it may be gone or cost more. Which room is the same one would have to be proved.
- **Prices below the suggested selling price must not be public.** Nuitée allows them for signed-in customers. All prices above were below the suggested AUD 953.75, also the one without points, so this needs an answer in any case ([#153](https://github.com/danijeljw-RPC/readytogo-travel/issues/153)).

## Not Known

- Whether Nuitée agrees to points being spent through a lower commission, and whether its account has a lowest commission.
- What a customer gets back when a booking with points is cancelled, wholly or in part. Our proposal: the money they paid, and their points.
- Whether spending points on a booking counts as part payment for tax and consumer law.
- How a voucher's discount is settled when the booking is cancelled. The guide does not say.

## Recommendation Before The Decision

1. Keep points as cash payouts for the launch. They work for every booking and depend on no supplier.
2. Do not build points at checkout with vouchers, and keep goodwill coupons switched off until paying for them by account card is approved.
3. Decide about a lower commission once hotels are live, our commission is set (#160) and Nuitée has confirmed it in writing. Signed-in customers and Nuitée hotels only.
