# Schema

Source of truth: the files in `supabase/migrations/`, applied in order. TypeScript mirror: `web/src/lib/database.types.ts`. Call everything through `web/src/lib/api.ts`.

There are no teams, points, or games in the data model anymore. Teams went in `20261024020000_individual_players.sql`, building capture in `20261024040000_remove_building_capture.sql`, and mini-games, photo hunts, and points in `20261029000000_remove_games_and_points.sql`. A drop is now a check-in or a meetup, and a check-in counts as attendance.

## Identity

Every request carries a JWT. Its `sub` claim is the user's id: the Auth0 user id (`auth0|abc…`) or, in fallback mode, the Supabase anonymous user id. `players.auth_id` stores that `sub`, and the database fills it in automatically on insert. You never send it.

A user is an **admin** if either:

- the Auth0 ID token has `app_role: "admin"` (set by the Auth0 Action from the user's Auth0 roles), or
- their `players.is_admin` is `true` (set by hand in the Supabase dashboard; this is how admins work in fallback mode).

A player is an **organizer** of a club once an admin approves their request (`club_organizers`). Admins can do everything an organizer can, for every club.

## Tables

### `players`

| column | type | notes |
| --- | --- | --- |
| `id` | uuid | |
| `auth_id` | text | JWT `sub`, unique, set by the database |
| `display_name` | text | 1–32 chars |
| `color` | text | hex map color, server-assigned on insert (least-used color of a 12-color palette) |
| `is_admin` | boolean | default false |
| `created_at` | timestamptz | |

Every signed-in user can read all players. A player can insert and update only their own row, and only `display_name`. `color` and `is_admin` can't be written by clients.

### `drops`

| column | type | notes |
| --- | --- | --- |
| `id` | uuid | |
| `title` | text | |
| `type` | `checkin` \| `meetup` | `meetup` = a player's social pin from `create_meetup`. The enum still holds `minigame` and `photo_hunt` for old rows; a trigger refuses new ones |
| `lat`, `lng` | double precision | |
| `points` | integer | unused, left from the points system (default 10) |
| `status` | `active` \| `claimed` \| `expired` | default `active`. Check-ins stay `active` as people check in; `claimed` appears only on old rows |
| `hint_photo_url` | text | optional photo, public URL in the `drop-hints` storage bucket |
| `building_num` | text | PSU building number (`num` in `buildings.geojson`). null = open-ground drop. The map highlights a building while it hosts an active drop |
| `created_by` | uuid → `players` | |
| `created_at` | timestamptz | |
| `expires_at` | timestamptz | null = until cleared. Past this time nobody can check in even if `status` is still `active` |
| `subtitle` | text | optional line under the title; the hosting organization for imported campus events |
| `starts_at` | timestamptz | optional; when the event behind the drop begins. The drop card shows it with `expires_at` |
| `source_id` | text | unique. Set only on drops seeded from campus events (`discover:<event id>`, by `web/scripts/seed-event-drops.mjs`); null for drops made in `/admin` |

Old columns from photo hunts and mini-games (`twist`, `search_radius_m`, `first_found_at`, `game`) are still there, unread. Only admins can insert, update, or delete. Everyone signed in can read.

### `claims` (check-ins at drops)

| column | type | notes |
| --- | --- | --- |
| `id` | uuid | |
| `drop_id` | uuid → `drops` | unique together with `player_id`: one check-in per player per drop |
| `player_id` | uuid → `players` | who checked in |
| `points` | integer | unused, left from the points system |
| `created_at` | timestamptz | |

Read-only for clients; rows come only from `claim_drop`. Old claims from games and photo hunts are kept. A check-in at a drop seeded from a campus event also checks the player in to that event (`event_checkins`, by a trigger).

### `drop_secrets`

| column | type | notes |
| --- | --- | --- |
| `drop_id` | uuid → `drops` | primary key |
| `claim_code` | text | 32-char random code encoded in the drop's QR |

Created automatically by a trigger when a drop is inserted. **Only admins can read it**; players never see codes except by scanning. The QR encodes `https://<app>/claim/<drop_id>?key=<claim_code>`. (Old photo hunts' hidden spots are in `hunt_lat`, `hunt_lng`, `hunt_building_num`.)

### Old game tables

`games`, `game_players`, `game_results`, and `campus_landmarks` hold old mini-game data. Nothing reads or writes them, and the functions that did were dropped.

### `discovered_areas` (fog of war)

| column | type | notes |
| --- | --- | --- |
| `player_id` | uuid | references `players`, cascade delete |
| `hex_id` | text | an area of the client's hex grid (`web/src/map/hexgrid.ts`): axial `"q:r"` from Old Main, 120 m edges. Checked against `^-?[0-9]{1,4}:-?[0-9]{1,4}$` |

Primary key `(player_id, hex_id)`. Deliberately **no timestamps or coordinates**, so it can't reconstruct where or when anyone walked. RLS: a player reads and inserts only their own rows (`player_id = current_player_id()`). No update or delete for anyone. Not in the Realtime publication.

### `discover_events` (live Penn State Discover listings)

| column | type | notes |
| --- | --- | --- |
| `id` | text PK | Discover's event id; a seeded drop points here with `source_id = 'discover:<id>'` |
| `title`, `organization`, `theme` | text | public listing facts only: no descriptions, organizer contacts, or attendees. `organization` is the club |
| `categories` | text[] | |
| `benefits` | text[] | Discover's `benefitNames` ("Free Food", "Free Stuff") |
| `starts_at`, `ends_at` | timestamptz | |
| `location` | text | as the organizer typed it |
| `building` | jsonb | `{ num, name, lat, lng, matched_by }` (`location text`, `coordinates`, or `gemini`); null for online events and ones away from University Park |
| `cancelled` | boolean | gone from a complete Discover fetch before it ended; cleared if it reappears |
| `synced_at` | timestamptz | |

Written only by `sync_discover_events`. RLS: signed-in players read every row; nobody writes. Events that ended over 30 days ago are pruned on each sync, **unless someone RSVP'd or checked in** (a club's history and second-visit rate need them). Not in the Realtime publication (search reads it per request).

### `player_profiles` (major and interests, private)

`player_id` (PK, references `players`, cascade delete), `major` (null, or 1–80 characters), `interests` (text[], each one of the ids in `web/src/lib/interests.ts`'s `INTERESTS`, enforced by a check constraint; keep the two lists in step), `updated_at`. RLS: a player reads, inserts, and updates **only their own row**; nobody deletes (clear the fields instead); anon has nothing. "For you" matching runs on the phone (`matchEvent`/`forYou`). The only other reader is `/api/club-insights`, which uses the service key to count how many profiles match a club's events and returns counts only.

### `event_rsvps` (WalkPSU's own "I'm going")

`event_id` (references `discover_events`, cascade delete), `player_id` (references `players`, cascade delete), `created_at`. Primary key `(event_id, player_id)`. RLS: a player reads only their own rows; no direct writes for anyone (`set_going` writes). Others see only counts, through `event_going` and `club_stats`, **never who is going**. Discover's own RSVP numbers (`rsvpTotal`) are deliberately not used.

### `event_checkins` (who came to a campus event)

`event_id` (references `discover_events`, cascade delete), `player_id` (references `players`, cascade delete), `created_at`. Primary key `(event_id, player_id)`: one per player per event. Written by `check_in_event` (the door QR code, or GPS at the building) and by a trigger when someone checks in at a drop seeded from the event. RLS: a player reads only their own rows; no direct writes. Organizers see counts only, through `club_stats`.

### `event_secrets` (door QR codes)

`event_id` (PK, references `discover_events`), `code` (32-char random). Made the first time an organizer opens the event's QR code. RLS on with no policies and no grants: only `event_checkin_code` and `check_in_event` touch it. The QR encodes `https://<app>/checkin/<event_id>?key=<code>`.

### `club_organizers` and `organizer_requests`

`club_organizers (organization, player_id, approved_at)`, primary key `(organization, player_id)`: who runs which club. `organizer_requests (id, organization, player_id, note ≤ 200 chars, status pending | approved | declined, created_at, decided_at)`, with at most one pending request per player per club. RLS on both: a player reads their own rows, admins read all; no direct writes (`request_organizer` and `decide_organizer_request` write).

### `discover_locations` (Gemini placement cache)

`location` (PK, lowercased with whitespace collapsed), `building_num` (null: Gemini said it isn't a campus building), `checked_at`. Service role only, so each free-text location costs one Gemini call ever. Players have no privileges on it.

## Functions

- **`claim_drop(p_drop_id, p_lat?, p_lng?, p_code?) → claims`**. Checks the caller in at a drop. Proof is either the drop's QR `p_code` (any distance) or a GPS position within `claim_radius_m()`. One check-in per player; the drop stays `active` for everyone else. It raises an error with a user-facing message when:
  - the caller hasn't joined,
  - the drop is a meetup (nothing to check in to), an old game or hunt, gone, or expired,
  - the code is wrong,
  - there's no code and no position,
  - there's no code and the caller is too far away,
  - the caller already checked in there.

  Client: `claimDrop(dropId, { lat, lng })` or `claimDrop(dropId, { code })`.
- **Meetups and clearing:**
  - `create_meetup(p_text, p_lat, p_lng, p_minutes = 60, p_building_num?) → drops`. Any joined player. Inserts a `meetup` drop titled with the trimmed text (3–80 characters), subtitle "Started by <name>", at the given position (must be within 5 km of Old Main), expiring after `p_minutes` clamped to 15–180. Posting again expires the player's previous live meetup, and a player can post at most 5 an hour. Client: `createMeetup(...)`.
  - `close_drop(p_drop_id)`. Admins may clear any drop; a player may end a meetup they started. Sets `status = 'expired'` (and `expires_at` to now), never deletes, so the drop's check-ins stay. Client: `closeDrop(dropId)`.
- **`discover_area(p_hex_id) → boolean`**. Records an area for the caller; `true` if new, `false` if they already had it (duplicates are ignored). Runs as the caller (`security invoker`), so the insert policy applies. The client calls it from `DiscoveryProvider` only on a GPS fix with accuracy ≤ 20 m inside one of the campus areas. Client: `discoverArea(hexId)`, `getDiscoveredAreas()`.
- **Event RSVPs:**
  - `event_going(p_event_ids text[]) → (event_id, going, me)[]`. Each listed event's going count and whether the caller is going (first 100 ids; unknown ids are left out). Counts only. Client: `getGoing(eventId)`.
  - `set_going(p_event_id, p_going) → integer`. Turns the caller's RSVP on or off and returns the new count. Going is refused for an event that's over or cancelled (or unknown, or before joining); un-RSVPing always works. Client: `setGoing(eventId, going)`.
- **Event check-ins and clubs** (`20261029010000_clubs.sql`):
  - `check_in_event(p_event_id, p_lat?, p_lng?, p_code?) → boolean`. Checks the caller in to a campus event with its door QR code (any distance) or GPS within `claim_radius_m()` of its building. Open from 30 minutes before the start until the end. Refused: not joined, unknown, cancelled, too early, over, a wrong code, no position, too far, or GPS for an event with no building. `true` the first time, `false` if already in. Client: `checkInEvent(eventId, proof)`.
  - `request_organizer(p_organization, p_note?) → organizer_requests`. "I run this club." The club must have events in `discover_events`. Asking again while a request waits returns it; an organizer can't ask again; at most 5 pending per player. Client: `requestOrganizer(organization, note)`.
  - `decide_organizer_request(p_request_id, p_approve) → organizer_requests`. Admins only, pending requests only. Approving adds the `club_organizers` row. Client: `decideOrganizerRequest(id, approve)`.
  - `runs_club(p_organization) → boolean`. The caller is an admin or an organizer of the club.
  - `event_checkin_code(p_event_id) → text`. The event's door QR code, made on first use. Organizers of the event's club and admins only. Client: `getEventCheckinCode(eventId)`.
  - `club_stats(p_organization) → jsonb`. Organizers of the club and admins only. `{ organization, events: [{ id, title, starts_at, ends_at, cancelled, location, building, going, checked_in }], attendees, returning, rsvps, checkins }`: events from the last 90 days and every upcoming one, newest first. `attendees` is players who checked in to any of the club's events, `returning` those who checked in to two or more (the second-visit rate is `returning / attendees`). **Counts only, never player ids or names.** Client: `getClubStats(organization)`.
- **`sync_discover_events(p_events jsonb, p_complete boolean) → { events, cancelled, drops_rescheduled, drops_closed }`**. **Service role only**, called by `/api/sync-events`. Upserts every listing in `p_events` (duplicate ids count once; `lat`/`lng` aren't stored). Only when `p_complete` (the fetch got every page) does an upcoming event missing from the batch become `cancelled`, so a truncated fetch never cancels anything. Seeded drops follow their event: an `active` drop gets the event's new `starts_at`/`expires_at`, and a cancelled event's active drop is closed like `close_drop` (`status = 'expired'`, never deleted, so its check-ins stay). A drop that's already closed stays closed. Prunes events that ended over 30 days ago and that nobody RSVP'd or checked in to.
- **`current_player_id() → uuid`**. The caller's player id, so `/api` functions can identify the caller from their JWT.
- **`claim_radius_m() → meters`** (currently 60). This is the one place the GPS radius is defined. `claim_drop` and `check_in_event` use it, and the client fetches it (`getClaimRadius()` / `useClaimRadius()`) to draw each drop's circle and to enable the Check in buttons. Change it here and both follow.
- **`distance_m(lat1, lng1, lat2, lng2) → meters`**. Haversine on a 6,371 km sphere. `web/src/lib/geo.ts` `distanceM` uses the identical formula, so the client's "in range" matches the server.
- **`next_player_color() → text`**. Default for `players.color`.
- **`is_admin() → boolean`**. Used by RLS. It's callable from the client too, but the app derives admin status from the session.

## Realtime

`drops` and `claims` are in the `supabase_realtime` publication (so are the old game tables, unused). `subscribeToDrops(cb)` fires on every drop insert, update, or delete, which is enough to refresh the map.

## AI event search: `/api/search-events` and `search_quota`

`POST /api/search-events { query }` (Vercel function, `web/api/search-events.ts`) searches Penn State Discover events: the upcoming, uncancelled rows of `discover_events` (read as the caller). Until the first sync fills that table, or if its migration hasn't run (the server logs a reminder once), it searches the snapshot bundled with it instead (`web/scripts/data/discover-events.json`, refreshed by `npm run import-events`):

1. The caller must be a signed-in player (`current_player_id()` under their JWT). The query is 2–200 characters.
2. `use_search_quota() → boolean` takes one search from the caller's allowance (10 per 10 minutes) and refuses with 429 past it. If the function doesn't exist yet (migration not run, `PGRST202`), the server counts the same allowance in memory per instance and logs a reminder once, so search keeps working. Runs as the caller; `search_quota (player_id, window_start, used)` has RLS with no policies, so only the function touches it. It stores a counter only: **queries are never stored or logged**.
3. Gemini gets the upcoming events (the soonest 300: id, title, organization, theme and categories, start time, location), the live drops the client sent (`drops: [{ id, title, at? }]`, up to 150; titles and building names only, never coordinates), and the query, wrapped as data. It returns up to 6 event `{ id, reason }` and the `drop_ids` that fit.
4. Ids are checked against the event list and the sent drops (unknown, ended, and duplicate ids are dropped). The response is `{ results: [{ id, title, organization, theme, starts_at, ends_at, location, building | null, reason }], dropIds: string[] }`; `building` is null for online or vaguely located events.

5. If Gemini can't answer (402 out of credits, 429/5xx after retries, or a garbled answer), `api/_keywordSearch.ts` ranks events and drops by keywords, synonym groups (food, music, sports, tech, ...), emoji, and time words in State College time, with reasons like "Mentions “pizza”". The response's `mode` is `"ai"` or `"keyword"`, and the sheet labels keyword results.

The app links a result to a seeded drop by `drops.source_id = 'discover:<event id>'`.

## Planning a walk: `/api/plan-route` (no longer called by the app)

The app plans walks through Ask WalkPSU (below), which uses the same route planning; this endpoint and its tests remain.

`POST /api/plan-route { request, from? }` (`web/api/plan-route.ts`, route logic in `web/api/_planRoute.ts`) turns "free 2–6 today, into music" into a walking route through up to 3 campus events. No new tables: it reads the same events as search (`api/_events.ts`) and takes from the **same allowance** (`use_search_quota()`, 10 AI requests per 10 minutes shared between search and plans).

1. The caller must be a signed-in player; the request is 2–200 characters. `from` is optional: the number of the building the player is nearest (within 250 m, worked out on the phone). The client never sends coordinates, and an unknown `from` is ignored.
2. Gemini gets the current State College time, the events at a building in the coming week (id, title, organization, theme and categories, start, end, building name; no coordinates), and the request, wrapped as data. It returns the free window (`date` YYYY-MM-DD, `start`/`end` HH:MM local) and up to 12 picks `{ id, reason }`, best first. It does not order them or plan walking.
3. The window is checked (real, not over, starts within a week, at most 16 hours; a start in the past becomes now). If it isn't valid, `parseWindow` reads it from the words ("2-6", "until 5", "after 7 tomorrow", "Saturday 1-4pm", "14:00 to 18:00", "this afternoon", "next 2 hours"; bare 1–7 mean PM; a time already past today means tomorrow).
4. Picks are checked against the events (unknown, duplicate, online, multi-day, and outside-the-window ones are dropped). `planRoute` then tries every order of the top 12 for the best route of up to 3 stops: walking is the straight-line distance × 1.3 at 80 m/min (the same building is no walk), each stop gets at least 20 minutes (or the whole event), no one arrives before an event starts or stays past its end or the window, repeat sessions of one event count once, and a route earns each pick's rank score minus a little per minute walking or waiting. Each stop then lasts until it's time to walk to the next.
5. If Gemini can't answer, the window comes from `parseWindow` and the picks from keyword matching on what's left of the request once times are removed (`interestsIn`), or every event in the window when nothing's left or nothing matched. `mode` is `"ai"` or `"keyword"`, and keyword plans are labeled.

The response is `{ window: { start, end, label }, stops: [{ event: <search result shape>, arrive_at, leave_at, walk_min, walk_m }], from: { num, name } | null, mode }`. Requests are never stored or logged; the plan lives only in the app's memory until cleared.

## Club events from flyers: `/api/read-flyer`, `club_event_submissions`

`discover_events.source` is `'discover'` (synced) or `'club'` (an organizer's event, approved by an admin; id `club-<submission uuid>`). Club events behave like any event: players read them, RSVP, and check in, and `club_stats` and door QR codes include them. `sync_discover_events` ignores incoming `club-` ids and, on a complete fetch, cancels only `source = 'discover'` rows (20261209010000_club_events.sql).

`club_event_submissions (id, organization, submitted_by → players on delete cascade, title, theme, benefits, starts_at, ends_at, location, building, status pending|approved|declined, event_id, created_at, decided_at)`. RLS: readable by `runs_club(organization)` (the club's organizers and every admin); no direct writes.

- `submit_club_event(p_organization, p_title, p_starts_at, p_ends_at, p_location?, p_building?, p_theme?, p_benefits?)`: callers must run the club. The title is 3–120 characters; the event must end after it starts and not be over, start within 120 days, and last at most 12 hours. The building, if given, needs a valid `num`, a name, and numeric `lat`/`lng` within 5 km of Old Main. The theme must be one of `EVENT_THEMES`' keys, perks must be `Free Food` or `Free Stuff`, and a player may have at most 10 waiting. Returns the pending submission.
- `decide_club_event(p_submission_id, p_approve)`: admins only, once per submission. Approving inserts the `discover_events` row (refused if the event is already over).

`POST /api/read-flyer { organization, image (base64), type }` (`web/api/read-flyer.ts`): signed-in players who run the club (`runs_club`, as the caller); JPEG, PNG, or WebP up to about 3 MB (the phone sends a ~1600 px JPEG). It takes one request from the AI allowance. Gemini gets the photo, the club's name, and today's date, and returns the title, printed weekday, date, start and end, place, free food or stuff, and theme. The answer is `{ draft: { title, starts_at, ends_at, location, building, theme, benefits }, notes }`: times converted from State College time (an end before the start is the next day; no end means 2 hours, noted), the place matched to a building by name (or noted), and a note when the printed weekday doesn't match the date or the date has passed. Errors: 403 for a club the caller doesn't run, 422 for a photo that isn't a flyer, and 503 when Gemini can't answer (the organizer fills in the form by hand). The photo is never stored or logged.

## Meetup safety screening: `/api/screen-meetup` and `meetup_approvals`

`meetup_approvals (player_id → players on delete cascade, text, created_at)` (20261209000000_meetup_screening.sql) has RLS with no policies and no grants to `anon`/`authenticated`: players can't read or write it.

- `approve_meetup_text(p_player_id, p_text)` (service role only) records that this player may post this exact (trimmed) text, and deletes approvals older than 10 minutes.
- `create_meetup` now also requires an approval for the caller and that exact text from the last 10 minutes, checked after its other rules, and deletes it. A post refused for another reason (off campus, too many) keeps its approval, since the call rolls back.

`POST /api/screen-meetup { text }` (signed-in player, 3–80 characters) runs `api/_screen.ts`'s word rules first (phone numbers, emails, links, selling, drugs, threats, slurs), then asks Gemini to judge the rest, with the text wrapped as data. It answers `{ ok: true, mode }` after recording the approval with the service key, or `{ ok: false, reason, mode }`; `mode` is `"ai"` or `"rules"`. If Gemini can't answer, or the player's AI allowance (`use_search_quota`) is used up, the rules alone decide. Only the text is sent (never where the meetup is), and it's never logged.

## Live weather: `/api/weather`

`GET /api/weather` (public, no sign-in) returns `{ weather: { now: { tempF, text, kind, isDay }, hours: [{ at, tempF, text, kind, precipPct }], updatedAt } | null }`. `kind` is `clear | partly | clouds | fog | rain | snow | storm`, read from the forecast's words. The data comes from the National Weather Service: the hourly forecast for Old Main's grid point and the latest observation at University Park Airport (KUNV), with a generic User-Agent. It's cached 10 minutes per server instance (a failure for 1 minute), and the CDN may keep a good answer 5 minutes. `null` means the service couldn't be reached, and the map shows no weather. `/api/assistant` reads the same cache. No tables.

## Ask WalkPSU: `/api/assistant`

`POST /api/assistant { message, history?, drops?, from? }` (`web/api/assistant.ts`; no-AI parts in `web/api/_assistant.ts`) is the campus assistant behind the map's orb button. One Gemini call decides which of the app's own tools a message needs and fills in its arguments; the server then carries it out with the code the rest of the app uses. No new tables: it reads the same events as search and plans (`api/_events.ts`, now including `benefits` such as "Free Food") and takes from the **same allowance** (`use_search_quota()`: 10 AI requests per 10 minutes, shared by search, plans and the assistant).

1. The caller must be a signed-in player; the message is 2–300 characters. The prompt also gets the live weather and the server's own call on it (`weatherAdvice`: rain, snow, storms, or below 32°F in the next 3 hours means favor indoor events and shorter walks, and say so). `history` is the last 8 turns at most (`{ role: 'user' | 'assistant', text, events }`, text cut to 500 characters; `events` are the ids an answer showed, so "the first one" can be resolved). `drops` are live drops by title and building name, as for search. `from` is the number of the building the player is nearest (within 250 m, worked out on the phone). The client never sends coordinates.
2. Gemini gets the current State College time, the building name the player is near (if any), the conversation and message wrapped as data, the upcoming events (id, title, organization, theme, categories and perks, start, end, place, and the walk in minutes from `from`; no coordinates), and the drops. Every field of its answer is required, with the reply last: `{ action: search | plan | rsvp | show | answer, event_id, going, date, start, end, matches: [{ id, reason }], drop_ids, reply }`.
3. The server carries the action out:
   - `search`: up to 6 real, upcoming events (each once) and only drops the client sent. Time words in the message ("tonight", "today", "tomorrow", "this weekend") are enforced: an event at another time is dropped.
   - `plan`: the window is checked (`checkWindow`, else `parseWindow` on the message); picks must be walkable and inside the window; `planRoute` builds the route (Gemini never decides timing). The answer carries the same `PlanAnswer` as `/api/plan-route`.
   - `rsvp`: `set_going` **as the caller** (RLS and its refusals apply). Cancelling is checked against the caller's own `event_rsvps` (own rows only), which Gemini never sees: the event it picked if they're going to it, else their only upcoming RSVP, else a list to choose from.
   - `show`: the event to fly to and open. `answer`: Gemini's reply with the events it mentions.
   Replies for found-nothing, nothing-fits, and RSVPs are the server's own words, so they can't contradict what was done.
4. If Gemini can't answer, `keywordIntent` reads the message: "I'm going", "count me in", "can't make it" are RSVPs (the event named by title words or by position among those shown, "the second one"); "plan", "I'm free", "free 2–6", "next 2 hours" are plans (`parseWindow` + keyword picks); anything else is a keyword search. `mode` is `"keyword"`, and the app labels it.

The response is `{ reply, action, mode }`, where `action` is `{ kind: 'search', results, dropIds }`, `{ kind: 'plan', plan }`, `{ kind: 'rsvp', event, going, count }`, `{ kind: 'show', event }`, or `{ kind: 'answer', results }`. Messages are never stored or logged; the conversation lives only in the app's memory. The app no longer calls `/api/search-events` (the assistant replaced the search bar); the endpoint and its tests remain.

## Live event sync: `/api/sync-events`

`POST /api/sync-events` (`web/api/sync-events.ts`, logic in `web/api/_discover.ts`) refreshes `discover_events`. Supabase pg_cron calls it every 30 minutes (setup: `docs/SETUP.md`) with `Authorization: Bearer <DISCOVER_SYNC_SECRET>`; any other caller gets 401. `npm run sync-events` runs the same sync from a terminal.

1. Fetches Discover's public event search (approved, not yet ended; 100 per page, up to 5 pages). More than 5 pages makes the sync `complete: false`.
2. Keeps public listings and places each at a building: a building named in the location text, else the organizer's pin, never anything over 4 km from Old Main.
3. Leftovers with an in-person location (not Zoom, Teams, online, links...) are looked up in `discover_locations`. New ones (up to 120 per run) go to Gemini in one call with the buildings within 2.5 km of Old Main. Answers are checked against real building numbers, then cached, "none" included. If Gemini is down or `GEMINI_API_KEY` is unset, the sync goes ahead and asks about those locations next time.
4. Calls `sync_discover_events(events, complete)` and returns a summary: `{ fetched, complete, placed: { text_or_pin, gemini, unplaced }, gemini, asked, events, cancelled, drops_rescheduled, drops_closed }`. A Discover or database failure returns 502 and is logged.

## Club insights: `/api/club-insights`

`POST /api/club-insights { organization }` (`web/api/club-insights.ts`, numbers in `web/api/_clubInsights.ts`) feeds the club dashboard's "Interested" count and "Next event ideas":

1. The caller must be a signed-in player, and `club_stats` (called **as the caller**) must let them in, so only the club's organizers and admins get further. Otherwise 403.
2. With the service key it reads the club's upcoming events, every `player_profiles` row (up to 5,000), those events' RSVPs, and campus events from 60 days ago to two weeks out with their check-in counts.
3. **Interested** = distinct players who RSVP'd to an upcoming event or whose profile matches it (`matchEvent` from `web/src/lib/interests.ts`, the same as "For you"). Returned as counts per event and in total.
4. **Suggestions**: `suggestSlots` scores each weekday at 12, 5, 6, 7 and 8 PM (State College time) by the club's own check-ins and RSVPs there, campus-wide check-ins, and how many other events already sit in that slot over the next two weeks (they split the audience), then picks three different days 2–14 days out, skipping dates the club already has an event, at the building where its events drew the most per event. With `GEMINI_API_KEY`, Gemini gets the same aggregated numbers (the club's own events, slot totals, the candidate buildings, the interested count; **nothing about any player**) and picks three; picks with an unknown weekday, an off-list hour, a repeated day, or no date in range are dropped, and an unknown building becomes no building. If no pick survives or Gemini fails, the numbers' picks are used.
5. Returns `{ interested, interestedByEvent, suggestions: [{ starts_at, building | null, reason }], mode: 'ai' | 'stats' }`. The dashboard labels `stats` suggestions as coming from the numbers.

### Presence: live player locations

Live locations use the Realtime **Presence** channel `campus`, keyed by player id. They are **never written to the database**. A player who has "Show me on the map" on (Profile; default on, stored per device) broadcasts this payload:

```ts
{ playerId, name, color, lat, lng }
```

It sends at most every 5 s, only while the app is open and visible. It untracks when the tab is hidden or the toggle is turned off. See `web/src/session/PresenceProvider.tsx`.

Trails are client-only too. My trail is kept in `localStorage` for today (per device and player) and never sent anywhere. Other players' tails are the last 2 minutes of Presence updates seen this session, in memory only. See `web/src/session/TrailProvider.tsx`.

## Storage

Bucket `drop-hints` is public-read. Only admins can upload to it. Use `uploadHintPhoto(file)`, which returns the public URL.

## Changing the schema

Add a new migration file (don't edit the applied one). Update `database.types.ts` and this doc in the same commit.
