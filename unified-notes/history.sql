begin;
create table if not exists public.pet_note_history (
  owner uuid not null references auth.users(id) on delete cascade,
  note_id text not null,
  version integer not null,
  title text,
  content text,
  saved_at timestamptz not null default now(),
  primary key(owner,note_id,version)
);
alter table public.pet_note_history enable row level security;
revoke all on public.pet_note_history from public,anon,authenticated;
grant select on public.pet_note_history to authenticated;
drop policy if exists history_owner on public.pet_note_history;
create policy history_owner on public.pet_note_history for select to authenticated
  using (owner=(select auth.uid()));

create or replace function public.save_pet_revision() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into public.pet_note_history(owner,note_id,version,title,content)
    values(old.owner,old.id,old.version,old.body->>'title',old.body->>'content');
  return new;
end;
$$;
revoke all on function public.save_pet_revision() from public,anon,authenticated;
drop trigger if exists pet_history on public.pet_items;
create trigger pet_history after update on public.pet_items
for each row when (
  old.kind='note' and not old.deleted and
  (new.deleted or (old.body->>'title') is distinct from (new.body->>'title')
   or (old.body->>'content') is distinct from (new.body->>'content'))
) execute function public.save_pet_revision();
commit;
