-- Club events from flyers. An organizer photographs their club's poster, Gemini drafts the event (/api/read-flyer),
-- the organizer checks it, and submit_club_event files it for review. An admin approves it (decide_club_event), and
-- only then does it become a row in discover_events, with source 'club': on the map, in search and Ask WalkPSU,
-- with RSVPs, check-ins, a door QR code, and the club's dashboard numbers like any Discover event. Waiting and
-- declined submissions are seen only by the club's organizers and admins.
--
-- The Discover sync never cancels a club event (it isn't on Discover); old ones are pruned like any other.

alter table discover_events add column source text not null default 'discover' check (source in ('discover', 'club'));

create table club_event_submissions (
  id uuid primary key default gen_random_uuid(),
  organization text not null,
  submitted_by uuid not null references players (id) on delete cascade,
  title text not null check (char_length(title) between 3 and 120),
  theme text,
  benefits text[] not null default '{}',
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  location text check (char_length(location) <= 120),
  -- { num, name, lat, lng }, or null when it isn't at a campus building.
  building jsonb,
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  -- The discover_events row it became, once approved.
  event_id text,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);

create index club_event_submissions_pending on club_event_submissions (created_at) where status = 'pending';
create index club_event_submissions_org on club_event_submissions (organization, created_at);

-- A club's organizers see its submissions; admins see all of them, to review. Writes go through the functions below.
alter table club_event_submissions enable row level security;
create policy "club organizers and admins" on club_event_submissions for select to authenticated using (runs_club(organization));
revoke insert, update, delete on club_event_submissions from anon, authenticated;
revoke select on club_event_submissions from anon;

-- An organizer files one of their club's events for an admin to review.
create function submit_club_event(
  p_organization text,
  p_title text,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_location text default null,
  p_building jsonb default null,
  p_theme text default null,
  p_benefits text[] default '{}'
)
returns club_event_submissions language plpgsql security definer set search_path = public as $$
declare
  v_player uuid := current_player_id();
  v_title text := trim(coalesce(p_title, ''));
  v_location text := nullif(trim(coalesce(p_location, '')), '');
  v_submission club_event_submissions;
begin
  if v_player is null then
    raise exception 'Join before adding events';
  end if;
  if not runs_club(p_organization) then
    raise exception 'Only this club''s organizers can add its events';
  end if;
  if char_length(v_title) < 3 or char_length(v_title) > 120 then
    raise exception 'Give the event a title of 3 to 120 characters';
  end if;
  if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
    raise exception 'The event has to end after it starts';
  end if;
  if p_ends_at <= now() then
    raise exception 'That event is already over';
  end if;
  if p_starts_at > now() + interval '120 days' then
    raise exception 'Add events up to 4 months ahead';
  end if;
  if p_ends_at - p_starts_at > interval '12 hours' then
    raise exception 'Events can last up to 12 hours';
  end if;
  if char_length(v_location) > 120 then
    raise exception 'Keep the place under 120 characters';
  end if;
  if p_building is not null and (
    jsonb_typeof(p_building) <> 'object'
    or coalesce(p_building->>'num', '') !~ '^[0-9A-Za-z]{1,12}$'
    or char_length(coalesce(p_building->>'name', '')) not between 1 and 120
    or jsonb_typeof(p_building->'lat') <> 'number' or jsonb_typeof(p_building->'lng') <> 'number'
    or distance_m((p_building->>'lat')::double precision, (p_building->>'lng')::double precision, 40.7982, -77.8599) > 5000
  ) then
    raise exception 'Unknown building';
  end if;
  if p_theme is not null and p_theme not in ('Social', 'ThoughtfulLearning', 'Arts', 'Cultural', 'Spirituality', 'GroupBusiness', 'CommunityService', 'Fundraising', 'Athletics') then
    raise exception 'Unknown event type';
  end if;
  if not coalesce(p_benefits, '{}') <@ array['Free Food', 'Free Stuff'] then
    raise exception 'Unknown perk';
  end if;
  if (select count(*) from club_event_submissions where submitted_by = v_player and status = 'pending') >= 10 then
    raise exception 'You have 10 events waiting. Wait for an admin to review them';
  end if;

  insert into club_event_submissions (organization, submitted_by, title, theme, benefits, starts_at, ends_at, location, building)
  values (
    p_organization, v_player, v_title, p_theme, coalesce(p_benefits, '{}'), p_starts_at, p_ends_at, v_location,
    case when p_building is null then null
      else jsonb_build_object('num', p_building->>'num', 'name', p_building->>'name', 'lat', (p_building->'lat'), 'lng', (p_building->'lng'), 'matched_by', 'organizer') end
  )
  returning * into v_submission;
  return v_submission;
end;
$$;

-- Admins approve (it goes on the map as a club event) or decline a waiting submission.
create function decide_club_event(p_submission_id uuid, p_approve boolean)
returns club_event_submissions language plpgsql security definer set search_path = public as $$
declare
  v_submission club_event_submissions;
begin
  if not is_admin() then
    raise exception 'Only admins can review club events';
  end if;
  update club_event_submissions
  set status = case when p_approve then 'approved' else 'declined' end, decided_at = now(),
      event_id = case when p_approve then 'club-' || id::text end
  where id = p_submission_id and status = 'pending'
  returning * into v_submission;
  if not found then
    raise exception 'That event was already reviewed';
  end if;
  if p_approve then
    if v_submission.ends_at <= now() then
      raise exception 'That event is already over';
    end if;
    insert into discover_events (id, title, organization, theme, categories, benefits, starts_at, ends_at, location, building, cancelled, source)
    values (
      v_submission.event_id, v_submission.title, v_submission.organization, v_submission.theme, '{}', v_submission.benefits,
      v_submission.starts_at, v_submission.ends_at, coalesce(v_submission.location, v_submission.building->>'name'), v_submission.building, false, 'club'
    );
  end if;
  return v_submission;
end;
$$;

revoke execute on function submit_club_event, decide_club_event from public, anon;
grant execute on function submit_club_event, decide_club_event to authenticated;

-- As in 20261029010000_clubs.sql, except a complete fetch only cancels Discover's own events: club events aren't on
-- Discover, so their absence means nothing.
create or replace function sync_discover_events(p_events jsonb, p_complete boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_events integer;
  v_cancelled integer := 0;
  v_rescheduled integer;
  v_closed integer;
begin
  if jsonb_typeof(p_events) is distinct from 'array' then
    raise exception 'p_events must be an array';
  end if;

  insert into discover_events as d (id, title, organization, theme, categories, benefits, starts_at, ends_at, location, building, cancelled, synced_at)
  select distinct on (e->>'id')
    e->>'id', e->>'title', e->>'organization', e->>'theme',
    array(select jsonb_array_elements_text(coalesce(e->'categories', '[]'))),
    array(select jsonb_array_elements_text(coalesce(e->'benefits', '[]'))),
    (e->>'starts_at')::timestamptz, (e->>'ends_at')::timestamptz, e->>'location',
    nullif(e->'building', 'null'::jsonb), false, now()
  from jsonb_array_elements(p_events) e
  where e->>'id' not like 'club-%'
  order by e->>'id'
  on conflict (id) do update set
    title = excluded.title, organization = excluded.organization, theme = excluded.theme,
    categories = excluded.categories, benefits = excluded.benefits, starts_at = excluded.starts_at,
    ends_at = excluded.ends_at, location = excluded.location, building = excluded.building, cancelled = false,
    synced_at = now();
  get diagnostics v_events = row_count;

  if p_complete then
    update discover_events set cancelled = true, synced_at = now()
    where not cancelled and ends_at > now() and source = 'discover'
      and not exists (select 1 from jsonb_array_elements(p_events) e where e->>'id' = discover_events.id);
    get diagnostics v_cancelled = row_count;
  end if;

  update drops dr set starts_at = d.starts_at, expires_at = d.ends_at
  from discover_events d
  where dr.source_id = 'discover:' || d.id and dr.status = 'active' and not d.cancelled
    and (dr.starts_at is distinct from d.starts_at or dr.expires_at is distinct from d.ends_at);
  get diagnostics v_rescheduled = row_count;

  update drops dr set status = 'expired', expires_at = least(coalesce(dr.expires_at, now()), now())
  from discover_events d
  where dr.source_id = 'discover:' || d.id and dr.status = 'active' and d.cancelled;
  get diagnostics v_closed = row_count;

  delete from discover_events d
  where d.ends_at < now() - interval '30 days'
    and not exists (select 1 from event_rsvps r where r.event_id = d.id)
    and not exists (select 1 from event_checkins c where c.event_id = d.id);

  return jsonb_build_object('events', v_events, 'cancelled', v_cancelled, 'drops_rescheduled', v_rescheduled, 'drops_closed', v_closed);
end;
$$;
