-- "Released" is what a payout does with reserved points. These are awards whose points still have to become available.
alter table rewards.releases rename to due_awards;
alter table rewards.due_awards rename constraint releases_pkey to due_awards_pkey;
alter table rewards.due_awards rename constraint releases_award_id_fkey to due_awards_award_id_fkey;
alter index rewards.releases_due_at_idx rename to due_awards_due_at_idx;
