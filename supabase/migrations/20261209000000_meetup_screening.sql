-- Meetup safety screening. A meetup's text must pass /api/screen-meetup (Gemini, or a word filter when Gemini can't
-- answer) before create_meetup accepts it. The server records the approval with the service key, and create_meetup
-- uses it up. Players can't write approvals, so the anon key can't skip the check.
--
-- meetup_approvals holds the approved text (public anyway once posted) for at most 10 minutes; never coordinates.

create table meetup_approvals (
  player_id uuid not null references players(id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now()
);
create index meetup_approvals_player on meetup_approvals (player_id, created_at);

-- RLS with no policies, and no grants: only the functions below and the service role touch it.
alter table meetup_approvals enable row level security;
revoke all on meetup_approvals from public, anon, authenticated;

-- Called by the server after screening, for the player who asked. Clears out stale approvals as it goes.
create function approve_meetup_text(p_player_id uuid, p_text text) returns void
language sql security definer set search_path = public as $$
  delete from meetup_approvals where created_at < now() - interval '10 minutes';
  insert into meetup_approvals (player_id, text) values (p_player_id, trim(coalesce(p_text, '')));
$$;

revoke execute on function approve_meetup_text from public, anon, authenticated;
grant execute on function approve_meetup_text to service_role;

-- As in 20261025010000_meetups.sql, plus: the exact text must have been screened for this player in the last
-- 10 minutes, and the approval is used up.
create or replace function create_meetup(
  p_text text,
  p_lat double precision,
  p_lng double precision,
  p_minutes integer default 60,
  p_building_num text default null
)
returns drops language plpgsql security definer set search_path = public as $$
declare
  v_player players;
  v_text text := trim(coalesce(p_text, ''));
  v_drop drops;
begin
  select * into v_player from players where id = current_player_id();
  if not found then
    raise exception 'Join the game before posting a meetup';
  end if;
  if char_length(v_text) < 3 or char_length(v_text) > 80 then
    raise exception 'Say what''s happening in 3 to 80 characters';
  end if;
  if p_lat is null or p_lng is null then
    raise exception 'Turn on location to post a meetup';
  end if;
  -- Within 5 km of Old Main: University Park, not anywhere on Earth.
  if distance_m(p_lat, p_lng, 40.7982, -77.8599) > 5000 then
    raise exception 'Meetups have to be on campus';
  end if;
  if p_building_num is not null and p_building_num !~ '^[0-9A-Za-z]{1,12}$' then
    raise exception 'Unknown building';
  end if;
  if (select count(*) from drops where created_by = v_player.id and type = 'meetup' and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'That''s a lot of meetups. Try again in a bit';
  end if;
  -- Last, so a refusal above leaves the approval for the next try (the whole call rolls back anyway).
  delete from meetup_approvals
  where ctid = (
    select ctid from meetup_approvals
    where player_id = v_player.id and text = v_text and created_at > now() - interval '10 minutes'
    limit 1
  );
  if not found then
    raise exception 'This meetup hasn''t been checked yet. Try posting it again';
  end if;

  update drops set status = 'expired'
  where created_by = v_player.id and type = 'meetup' and status = 'active';

  insert into drops (title, subtitle, type, lat, lng, points, building_num, created_by, starts_at, expires_at)
  values (
    v_text, 'Started by ' || v_player.display_name, 'meetup', p_lat, p_lng, 1, p_building_num, v_player.id, now(),
    now() + make_interval(mins => least(greatest(coalesce(p_minutes, 60), 15), 180))
  )
  returning * into v_drop;
  return v_drop;
end;
$$;

revoke execute on function create_meetup from public, anon;
grant execute on function create_meetup to authenticated;
