---
adr_id: ADR-0016
title: Support Files Without Malware Scanning
status: accepted
date_proposed: 2026-12-30
date_accepted: 2026-12-30
date_rejected: null
date_superseded: null
superseded_by: null
supersedes: []
decision_owners:
  - Product
  - Architecture
related_issues: []
related_adrs:
  - ADR-0010
  - ADR-0014
related_plans: []
related_docs:
  - docs/domain/support-tickets-and-guest-access.md
  - docs/security/data-retention-and-legal-hold.md
---

<!-- markdownlint-disable MD013 MD025 -->

# ADR-0016 — Support Files Without Malware Scanning

## Status

Accepted on 2026-12-30.

## Context

[ADR-0010](ADR-0010-mvp-runtime-storage-and-delivery-baseline.md) keeps every uploaded file unavailable until ClamAV has passed it. [ADR-0014](ADR-0014-typescript-backend-on-cloudflare-workers.md) moved the backend to Cloudflare Workers, where ClamAV does not run, so customers could not send files at all.

Customers need to send documents and photos with a request for help. Only support staff and the customer who sent a file can open it.

## Decision Drivers

- Customers can send the documents a request depends on.
- A file must never run or open inside our own sites.
- No extra service to run, pay for or send customers' documents to.

## Options Considered

### Option A — Keep uploads off until a scanner exists

Safe, but customers cannot send anything.

### Option B — Use an outside scanning service

Files are checked, but customers' documents go to another company, and uploads stop when it does.

### Option C — Store files as sent and only ever download them

Files are not scanned by the platform. Staff machines scan files when they are opened.

## Decision

Option C.

1. Files are stored exactly as sent in the private R2 bucket `rtgt-support-attachments`. The platform does not scan them.
2. A file leaves the platform only as a download, with `Content-Disposition: attachment`, a neutral content type and `nosniff`. It is never shown in the browser.
3. Downloads work only for signed-in support staff and for the signed-in customer who owns the request. The Worker checks this each time and streams the file. There are no public or signed URLs.
4. Only signed-in customers can add files, and only to their own message, within an hour of sending it.
5. Accepted types are PDF, JPG, JPEG, PNG, HEIC, WEBP, DOC, DOCX and TXT. The name and the contents must agree. DOCX files with macros are refused.
6. The limits stay at 10 MiB a file, five files a message and 50 MiB a request.
7. Uploads, downloads and refused downloads are recorded in the support audit events.

This replaces the quarantine, ClamAV, signed URL and file type rules in ADR-0010, and the statement in ADR-0014 that the attachment safety rules are unchanged.

## Consequences

### Positive

- Customers can send files, and staff get them at once.
- Customers' documents go to no other company.

### Negative

- An infected file can reach staff. The type checks do not detect malware.
- DOC files can hold macros, and are accepted.

### Risks

- Staff safety depends on every support machine having a working scanner. A machine without one must not be used to open customers' files.

## Dependencies

Support staff use machines with their own malware scanner.

## Related Documents

- [Support Tickets, Guest Access and Private Attachments](../../domain/support-tickets-and-guest-access.md)
- [Data Retention and Legal Hold](../../security/data-retention-and-legal-hold.md)
