<!-- markdownlint-disable MD013 -->

# Support Mailbox Check

`support@readytogo.travel` is a shared mailbox in Microsoft 365. This check shows whether Microsoft is ready to receive mail for it.

## Why it is needed

On 29 December 2026 the domain was added to Microsoft 365. Its DNS records were correct and Microsoft showed it as healthy, but its servers did not agree with each other: some accepted mail for the mailbox, and others refused it with:

```text
551 5.5.1 Unable to relay non-accepted domain ATTR45
```

The first test email reached a server that refused it, and bounced. A bounce can also put the address on Cloudflare's suppression list, which blocks later emails to it. So check first, and send only when every try is accepted.

| Sydney time, 29 December 2026 | Accepted | Refused |
| --- | --- | --- |
| 2:13 pm | 4 | 10 |
| 2:17 pm | 5 | 5 |
| 2:53 pm | 7 | 6 |
| 2:55 pm | 5 | 3 |

## 1. Check the mailbox

```bash
scripts/check-mailbox.py
```

It connects to `readytogo-travel.mail.protection.outlook.com`, the domain's mail server, and starts to deliver a message to the mailbox. It hangs up once the server has answered whether it accepts the address, so no email is sent. It does this 10 times, because each connection can reach a different server. It uses IPv4, because Microsoft refuses many home IPv6 addresses.

| Result | Meaning |
| --- | --- |
| `accepted` (250) | This server knows the domain and the mailbox. |
| `refused` (551, non-accepted domain) | This server does not know the domain yet. |
| `refused` (550, recipient address rejected) | The domain is known, but the mailbox does not exist. |
| `not counted` | The server refused your internet connection, or could not be reached. This says nothing about the mailbox. Wait a few minutes, or use another connection. |

Go on only when all 10 are accepted. A single accepted try proves nothing: that is how the first test came to bounce.

Some internet providers block port 25. If every try is `not counted` with a timeout, use another connection.

## 2. Send one test

This opens a real support request on the live site, which emails the mailbox within about a minute:

```bash
curl -sS -X POST https://api.readytogo.travel/api/v1/support/tickets \
  -H 'Content-Type: application/json' \
  -d '{"contactName":"Support Mailbox","contactEmail":"support@readytogo.travel","category":"General","message":"Checking that support emails arrive."}'
```

## 3. Confirm that it arrived

1. Look in the shared mailbox, then Junk, for "We have your request" from `no-reply@readytogo.travel`.
2. In the Cloudflare dashboard, open Compute > Email Service > Email Sending > Activity log. It says whether the email was delivered. Our own queue says `Sent` even when an email bounces later ([issue #47](https://github.com/danijeljw-RPC/readytogo-travel/issues/47)).
3. If it bounced, remove `support@readytogo.travel` from Suppressions if it is listed.
4. Close the test request on the staff site.

## If it is still refused a day later

Open a ticket in the Microsoft 365 admin centre. Include the refusal exactly as printed: the name and time in its square brackets identify the server.
