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

begin;
alter table public.pet_note_history add column if not exists reason text not null default 'edit';

-- Lock the current row and reserve its version number for the snapshot.
create or replace function public.snapshot_pet_note(p_id text,p_version integer)
returns integer language plpgsql security definer set search_path='' as $$
declare item public.pet_items%rowtype;
begin
  select * into strict item from public.pet_items
    where owner=auth.uid() and kind='note' and id=p_id and not deleted and version=p_version
    for update;
  insert into public.pet_note_history(owner,note_id,version,title,content,reason)
    values(item.owner,item.id,item.version,item.body->>'title',item.body->>'content','manual');
  update public.pet_items set body=body
    where owner=item.owner and kind='note' and id=p_id returning version into p_version;
  return p_version;
end;
$$;
revoke all on function public.snapshot_pet_note(text,integer) from public,anon;
grant execute on function public.snapshot_pet_note(text,integer) to authenticated;
commit;
