-- Swish Commerce, phase 2 (part 1): new transaction statuses.
-- Kept in its own file: a new enum value cannot be used in the transaction that adds it,
-- so nothing else may be in this file, and the next migration runs in a later transaction.
alter type tx_status add value if not exists 'failed';
alter type tx_status add value if not exists 'cancelled';
