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

begin;
create or replace function public.save_pet_revision() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  auto_edit boolean := coalesce(new.body->>'_petAutoBase' = old.version::text,false);
  last_at timestamptz;
  last_reason text;
begin
  new.body := new.body - '_petAutoBase';
  if not new.deleted and (old.body->>'title') is not distinct from (new.body->>'title')
    and (old.body->>'content') is not distinct from (new.body->>'content') then
    return new;
  end if;
  if auto_edit and not new.deleted then
    select saved_at,reason into last_at,last_reason from public.pet_note_history
      where owner=old.owner and note_id=old.id order by version desc limit 1;
    if last_reason in ('auto','manual') and last_at > now()-interval '5 minutes' then
      return new;
    end if;
  end if;
  insert into public.pet_note_history(owner,note_id,version,title,content,reason)
    values(old.owner,old.id,old.version,old.body->>'title',old.body->>'content',
      case when new.deleted then 'delete' when auto_edit then 'auto' else 'protected' end);
  return new;
end;
$$;
revoke all on function public.save_pet_revision() from public,anon,authenticated;
drop trigger if exists pet_history on public.pet_items;
create trigger pet_history before update on public.pet_items
for each row when (old.kind='note' and not old.deleted)
execute function public.save_pet_revision();
commit;
