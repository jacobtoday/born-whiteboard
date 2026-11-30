# Born Roadmap Boards

Whiteboards for planning Born's internal tools and client solutions.
Multiple boards, each Private, Team or Public. Live updates between everyone on a board.

## Files
- `index.html` – the whole front end
- `server.js` – API, sign-in, live updates, snapshots
- `package.json` – one dependency (`pg`)

## Deploy on Railway (no terminal needed)
1. Create a new GitHub repo and upload these three files with the web UI (Add file → Upload files).
2. In Railway: New Project → Deploy from GitHub repo → pick the repo.
3. In the same project: New → Database → PostgreSQL.
4. Open the web service → Variables → add:
   - `DATABASE_URL` → reference the Postgres service's `DATABASE_URL`
   - `ALLOWED_DOMAIN` → `borntheagency.com` (only these emails can create accounts)
   - `NODE_ENV` → `production`
5. Settings → Networking → Generate Domain. Open it and create your account.
   **The first account created becomes the admin.**

Tables are created automatically on first start.

## Who sees what
| Visibility | Owner | Signed-in team | Anyone with the public link |
|---|---|---|---|
| Private | edit | – | – |
| Team | edit | edit | – |
| Public | edit | edit | view only |

Only the owner (or the admin, on team/public boards) can change visibility, make a new public link, restore history or delete a board.

## Data safety
- Every change is saved to Postgres as it happens.
- A snapshot of each board is saved automatically every 15 minutes while people edit, plus before any restore or lane change. Kept 60 days. Restore from Board settings → History.
- Deleting a board is a soft delete: it disappears from the app but stays in the `boards` table (`deleted_at` is set). To bring one back: `UPDATE boards SET deleted_at = NULL WHERE id = '…';`

## Later: BornDesk integration
Everything goes through a JSON API (`/api/boards`, `/api/boards/:id`, `/api/boards/:id/ops`), so BornDesk can read or embed boards later.
To embed in an iframe, set `FRAME_ANCESTORS` to BornDesk's URL.

## Optional variables
- `PGSSL=require` – only if your database needs SSL (Railway's internal connection doesn't).
- `FRAME_ANCESTORS` – sites allowed to embed this app (default: itself only).
