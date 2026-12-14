begin;
create table if not exists public.pet_items (
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind text not null check (kind in ('note','folder','tag')),
  id text not null,
  body jsonb not null check (jsonb_typeof(body)='object'),
  version integer not null default 1,
  deleted boolean not null default false,
  primary key(owner,kind,id)
);
alter table public.pet_items enable row level security;
revoke all on public.pet_items from public, anon, authenticated;
grant select, insert (kind,id,body), update (body,deleted) on public.pet_items to authenticated;
drop policy if exists pet_owner on public.pet_items;
create policy pet_owner on public.pet_items for all to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));
create or replace function public.pet_bump_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;
drop trigger if exists pet_version on public.pet_items;
create trigger pet_version before update on public.pet_items
for each row execute function public.pet_bump_version();
commit;
