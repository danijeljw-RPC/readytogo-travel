#!/usr/bin/env bash
# Runs a real customer journey through the public API: search, checkout, payment session, booking.
# Usage: journey.sh hotel|flight          Pay in the browser when the link is printed.
#        journey.sh cancel CHECKOUT_ID    Show the refund on a confirmed booking, then cancel it.
# REFUNDABLE=1 picks only refundable offers. CARRIER=ZZ picks one airline (ZZ is Duffel's test airline).
# RTGT_API=https://api.readytogo.travel runs it against that API instead of the local one.
# NO_WAIT=1 stops once the payment link is printed.
set -euo pipefail
cd "$(dirname "$0")"
kind="${1:-hotel}"
api="${RTGT_API:-http://localhost:5080}/api/v1"
password="$(sed -n 's/^RTGT_DEMO_PASSWORD=//p' .env)"
command -v jq > /dev/null || { echo "This script needs jq." >&2; exit 1; }

if [ -n "${RTGT_API:-}" ]; then
  token="$(jq -n --arg p "$password" '{email:"traveller@example.com",password:$p}' | curl -sS --fail -o /dev/null -D - \
    "$RTGT_API/api/auth/sign-in/email" -H "Content-Type: application/json" --data @- \
    | tr -d '\r' | sed -n 's/^set-auth-token: //Ip')"
else
  token="$(curl -sS --fail http://localhost:8080/realms/rtgt/protocol/openid-connect/token \
    --data-urlencode grant_type=password --data-urlencode client_id=rtgt-local-cli \
    --data-urlencode username=traveller@example.com --data-urlencode "password=$password" \
    --data-urlencode "scope=openid profile email" | jq -r .access_token)"
fi
[ -n "$token" ] || { echo "Sign-in failed." >&2; exit 1; }

# call METHOD PATH [JSON]: prints the response, or stops with the API's error code.
call() {
  local body status
  body="$(curl -sS -X "$1" "$api$2" -H "Authorization: Bearer $token" -H "Content-Type: application/json" \
    -H "Idempotency-Key: $(uuidgen)" ${3:+--data "$3"} -w '\n%{http_code}')"
  status="${body##*$'\n'}"
  body="${body%$'\n'*}"
  if [ "$status" -ge 400 ]; then
    echo "$1 $2 answered $status: $(jq -r '.code // .title' <<< "$body")" >&2
    return 1
  fi
  printf '%s' "$body"
}
day() { date -v "+$1d" +%F 2> /dev/null || date -d "+$1 days" +%F; }

if [ "$kind" = cancel ]; then
  checkout_id="${2:?Usage: journey.sh cancel CHECKOUT_ID}"
  path="/checkouts/$checkout_id/components/$(call GET "/checkouts/$checkout_id" | jq -r '.components[0].id')"
  quote="$(call GET "$path/cancellation-quote")"
  jq -r 'if .canCancel then "Refund \(.currency) \(.refundAmount), fee \(.cancellationFee)" else "Cannot cancel: \(.reasonCode)" end' <<< "$quote"
  [ "$(jq .canCancel <<< "$quote")" = true ] || exit 1
  call POST "$path/cancellation" "$(jq '{acceptedRefundAmount:.refundAmount}' <<< "$quote")" | jq '{status,booking:.components[0]}'
  exit 0
fi

call PUT /me '{"preferredLocale":"en-AU","adultConfirmed":true}' > /dev/null
trip="$(call POST /trips "$(jq -n --arg t "Test $kind trip" --arg s "$(day 45)" --arg e "$(day 47)" \
  '{title:$t,primaryDestination:"Melbourne",startDate:$s,endDate:$e}')" | jq -r .id)"
traveller="$(call GET /travellers | jq -r 'map(select(.givenName=="Marlowe"))[0].id // empty')"
[ -n "$traveller" ] || traveller="$(call POST /travellers \
  '{"givenName":"Marlowe","familyName":"Pemberton","relationshipLabel":null,"isMinor":false,"guardianAuthorityConfirmed":false}' | jq -r .id)"

passengers=null
if [ "$kind" = hotel ]; then
  results="$(call POST /search/hotels "$(jq -n --arg in "$(day 45)" --arg out "$(day 47)" \
    '{destination:"Melbourne",checkIn:$in,checkOut:$out,adults:1,childAges:[],rooms:1,requestedCurrency:"AUD",pointOfSale:"AU"}')")"
  jq -r '"Found \(.offers|length) stays. Cheapest five:", (.offers[:5][]|"  \(.price.returnedCurrency) \(.price.minimumTotal)  \(.hotelName // .propertyName // .name), \(.roomName // .roomDescription // "")")' <<< "$results"
else
  results="$(call POST /search/flights "$(jq -n --arg d "$(day 45)" \
    '{legs:[{origin:"SYD",destination:"MEL",departureDate:$d}],adults:1,children:0,infants:0,cabinClass:"Economy",requestedCurrency:"AUD",pointOfSale:"AU"}')")"
  jq -r '"Found \(.offers|length) flights. Cheapest five:", (.offers[:5][]|"  \(.price.returnedCurrency) \(.price.minimumTotal)  \(.segments[0].marketingCarrier)\(.segments[0].flightNumber) \(.segments[0].departure)")' <<< "$results"
  passengers="$(jq -n --arg t "$traveller" '[{travellerId:$t,dateOfBirth:"1990-04-12",gender:"M",nationality:"AU",title:"mr"}]')"
fi

# Prices can change between search and checkout, so try a few offers before giving up.
details="$(jq -n --argjson p "$passengers" '{contact:{givenName:"Marlowe",familyName:"Pemberton",email:"traveller@example.com",phoneCountryCode:"61",phoneNumber:"491570156"},passengers:$p}')"
url=""
for offer in $(jq -r --arg refundable "${REFUNDABLE:-}" --arg carrier "${CARRIER:-}" '[.offers[] | select($refundable == "" or .refundable == true)
  | select($carrier == "" or .segments[0].marketingCarrier == $carrier)][:4][].offerId' <<< "$results"); do
  checkout="$(call POST /checkouts "$(jq -n --arg trip "$trip" --arg o "$offer" --arg t "$traveller" \
    '{tripId:$trip,offerIds:[$o],travellerAssignments:[{travellerId:$t}]}')")" || continue
  id="$(jq -r .id <<< "$checkout")"
  for _ in 1 2; do
    call POST "/checkouts/$id/acceptance" "$(call GET "/checkouts/$id" | jq '.currentRevision|{revisionNumber:.number,acceptedTotal:.total,currency,termsHash,policyVersion:"checkout-v1"}')" > /dev/null || break
    session="$(call POST "/checkouts/$id/payment-session" "$details")" && { url="$(jq -r .paymentSession.paymentUrl <<< "$session")"; break 2; }
  done
done
[ -n "$url" ] || { echo "No offer could be held for payment." >&2; exit 1; }

echo "Checkout $id: $(jq -r '.currentRevision|"\(.currency) \(.total)  \(.components[0].productDetail)"' <<< "$session")"
if [ "$url" = null ]; then echo "Canned test data has no payment page. Use the test screens at http://localhost:5081/search"; exit 0; fi
echo
echo "Pay here:  $url"
echo "Test card: 4242 4242 4242 4242, any future expiry, any CVC"
[ -z "${NO_WAIT:-}" ] || exit 0
echo "Waiting for the booking (Ctrl-C to stop)..."
for _ in $(seq 1 180); do
  sleep 5
  state="$(call GET "/checkouts/$id")"
  case "$(jq -r .status <<< "$state")" in
    PaymentPending | ReadyForPayment | BookingPending) ;;
    *) jq '{status,booking:.components[0],payment:.payments[-1]}' <<< "$state"; exit 0 ;;
  esac
done
