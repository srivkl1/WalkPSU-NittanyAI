# WalkPSU

**See what's happening across Penn State, walk there, and check in.**

### [Open WalkPSU → walk-psu-nittany-ai.vercel.app](https://walk-psu-nittany-ai.vercel.app/)

WalkPSU is a mobile-first web app that puts campus life at Penn State University Park on a live map. Students find events worth walking to and check in when they get there. Clubs see how many people were interested, how many came, and how many came back.

It started at HackPSU and runs in the browser, so there's nothing to install. Create an account or log in to get started.

## For students

- **See what's on.** Penn State Discover events for the coming week appear at their campus buildings, refreshed every 30 minutes.
- **Ask WalkPSU.** Type or speak to an AI assistant that finds events, RSVPs for you, and plans a walking route around your free time.
- **Get picks for you.** Add your major and interests to get matching events and reminders on the map.
- **Check in.** Use GPS at the building, or scan the club's QR code at the door.
- **Start a meetup.** Pin "volleyball here right now" for others to join. Posts are screened for safety first.
- **Explore campus.** Walking clears a fog of war over the map, with State College's live weather drawn on top.

## For clubs

- **Know who's coming back, without names.** A dashboard shows interest, RSVPs, check-ins, and the second-visit rate: the share of attendees who came to more than one event.
- **Post an event from a flyer.** Take a photo and Gemini drafts the details. The organizer checks them and an admin approves the event before it goes live.
- **Run the door.** Every event gets its own check-in QR code.
- **Plan the next one.** Get suggestions for when and where to hold your next event.

To get a dashboard, open one of your club's events in the app and ask to run the club. An admin reviews each request.

## Privacy

- Live locations are never stored. While the app is open, other users can see your name and location on the map; you can turn this off in Profile.
- Clubs and other students see counts only, never who RSVP'd or checked in.
- Assistant messages and flyer photos are sent to Gemini to be processed, but WalkPSU never stores them.

## How it works

- **Event pipeline:** a scheduled job syncs Penn State Discover into Postgres every 30 minutes. It matches each event to a building by name, then by map pin, and uses Gemini only for locations it still can't place.
- **AI with guardrails:** Gemini interprets requests, while the server checks every event it returns and calculates the walking times itself. If Gemini is unavailable, the assistant falls back to keyword matching.
- **Access control:** Postgres row-level security and database functions decide who can read and change data.
- **Tests:** unit, SQL, API, and end-to-end tests cover the app, including the database security rules.

| Part | Built with |
|---|---|
| Web app | React 19, TypeScript, Vite |
| Map | MapLibre GL, OpenFreeMap, 958 campus building footprints from PASDA |
| Data | Supabase (Postgres, Realtime, Storage) |
| Login | Auth0 |
| AI | Gemini |
| Weather | National Weather Service |
| Hosting | Vercel |

## Team

Built by [aasifsalmann](https://github.com/aasifsalmann), [benso911](https://github.com/benso911), [jxs7190](https://github.com/jxs7190), [Raydish1](https://github.com/Raydish1), and [srivkl1](https://github.com/srivkl1).

## Project docs

- [Database schema](docs/SCHEMA.md): tables, functions, and server rules
- [Architecture notes](CLAUDE.md): how the app fits together and what to know before changing it
- [Deployment setup](docs/SETUP.md): Supabase, Auth0, Vercel, and the event sync
