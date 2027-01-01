import { enqueueTermsChanged } from "../booking/customer-messages.ts";
import type { Services } from "../lib/api.ts";
import { acceptedTermsOf } from "./members.ts";
import { currentTerms } from "./settings.ts";

const atOnce = 200;

/** Emails members whose terms have changed since they accepted them, once for each version. Runs may overlap: each takes other members. */
export async function tellOfTerms({ db, now, rewardsEnabled }: Pick<Services, "db" | "now" | "rewardsEnabled">): Promise<void> {
  if (!rewardsEnabled) return;
  const version = (await currentTerms(db))?.version;
  if (version === undefined) return;
  await db.transaction(async (tx) => {
    const members = await tx.query<{ id: string; locale: string; isActive: boolean }>(
      `select m.customer_id as id, c.preferred_locale as locale, c.status = 'Active' as "isActive"
         from rewards.members m join consumer.customers c on c.id = m.customer_id
        where not exists (select 1 from rewards.terms_news t where t.customer_id = m.customer_id and t.version >= $1) order by m.customer_id limit ${atOnce} for no key update of m skip locked`, [version]);
    if (members.length === 0) return;
    const accepted = await acceptedTermsOf(tx, members.map(({ id }) => id));
    for (const { id, locale, isActive } of members) {
      if (isActive && (accepted.get(id) ?? version) < version) await enqueueTermsChanged(tx, now(), id, locale, version);
    }
    await tx.run(
      `insert into rewards.terms_news (customer_id, version) select id, $1 from unnest($2::uuid[]) id
       on conflict (customer_id) do update set version = greatest(terms_news.version, excluded.version)`, [version, members.map(({ id }) => id)]);
  });
}
