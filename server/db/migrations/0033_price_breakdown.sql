-- The supplier's own breakdown of an accepted price: base, taxes and fees in the charged currency. Null when it gave none that can be used.
alter table booking.checkout_revision_components
  add column breakdown jsonb,
  add constraint checkout_revision_components_breakdown_check check (breakdown is null or coalesce(
    (breakdown ->> 'base')::numeric >= 0 and (breakdown ->> 'taxes')::numeric >= 0 and (breakdown ->> 'fees')::numeric >= 0
    and (breakdown ->> 'base')::numeric + (breakdown ->> 'taxes')::numeric + (breakdown ->> 'fees')::numeric = minimum_total, false));
