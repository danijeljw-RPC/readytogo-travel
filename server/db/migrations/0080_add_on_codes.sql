-- What a customer needs to use an eSIM or a ride voucher that the supplier sold with a stay. Whoever has it can use it, so it is only ever kept encrypted.
create table booking.add_on_codes (
    component_booking_id uuid not null,
    kind character varying(10) not null,
    protected_details text not null,
    -- The last day on which it can be of use.
    ends_on date not null,
    created_at timestamptz not null,
    changed_at timestamptz not null,
    constraint pk_add_on_codes primary key (component_booking_id, kind),
    constraint ck_add_on_codes_kind check (kind in ('esim', 'ride')),
    constraint fk_add_on_codes_booking foreign key (component_booking_id) references booking.component_bookings (id) on delete cascade
);

-- What is sold beside a stay is part of its price, and neither the hotel's own nor a tax or fee.
alter table booking.checkout_revision_components
  drop constraint checkout_revision_components_breakdown_check,
  add constraint checkout_revision_components_breakdown_check check (breakdown is null or coalesce(
    (breakdown ->> 'base')::numeric >= 0 and (breakdown ->> 'taxes')::numeric >= 0 and (breakdown ->> 'fees')::numeric >= 0 and coalesce((breakdown ->> 'addOns')::numeric, 0) >= 0
    and (breakdown ->> 'base')::numeric + (breakdown ->> 'taxes')::numeric + (breakdown ->> 'fees')::numeric + coalesce((breakdown ->> 'addOns')::numeric, 0) = minimum_total, false));
