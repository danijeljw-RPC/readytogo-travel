-- Files are stored as sent and never scanned (ADR-0016), so nothing sets a scan result any more.
alter table support.support_attachments alter column scan_status set default 'NotScanned';
