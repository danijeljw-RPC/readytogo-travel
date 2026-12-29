#!/usr/bin/env python3
"""Asks Microsoft 365 whether it accepts mail for a mailbox. Sends no email.

Usage: scripts/check-mailbox.py [ADDRESS] [TRIES]
Exits 0 when every try is accepted. See docs/deployment/support-mailbox.md.
"""
import collections
import smtplib
import sys
import time

address = sys.argv[1] if len(sys.argv) > 1 else "support@readytogo.travel"
tries = int(sys.argv[2]) if len(sys.argv) > 2 else 10
domain = address.split("@")[1]
host = domain.replace(".", "-") + ".mail.protection.outlook.com"


def ask():
    # IPv4 only: home IPv6 addresses are often on a blocklist, whatever the mailbox's state.
    with smtplib.SMTP(host, 25, local_hostname=domain, timeout=15, source_address=("0.0.0.0", 0)) as server:
        server.starttls()
        server.ehlo()
        code, text = server.mail(f"no-reply@{domain}")
        if code == 250:
            code, text = server.rcpt(address)
        return code, text.decode(errors="replace")


counts = collections.Counter()
for number in range(1, tries + 1):
    if number > 1:
        time.sleep(2)
    try:
        code, text = ask()
    except (OSError, smtplib.SMTPException) as error:
        code, text = 0, f"{type(error).__name__}: {error}"
    if code == 250:
        result = "accepted"
    elif code == 0 or "Client host" in text:
        result = "not counted"
    else:
        result = "refused"
    counts[result] += 1
    print(f"{number:2} {result}: {code} {text}", flush=True)

print(", ".join(f"{count} {result}" for result, count in counts.items()))
sys.exit(0 if counts["accepted"] == tries else 1)
