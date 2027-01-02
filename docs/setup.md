[한국어 개요](../README.md) · [English overview](../README.en.md)

# Running and deploying UTable

The planner runs in the browser. Flask serves the page, looks up courses and manages signed-in accounts. The built-in sample lets you try the planner without setting up PostgreSQL or contacting a university service.

## Local run

Use Python 3.11 to match the [Docker image](../Dockerfile). Run commands from the repository root. Create a virtual environment with `python -m venv .venv`, then activate it with `.\.venv\Scripts\Activate.ps1` in PowerShell or `source .venv/bin/activate` in Bash.

```sh
python -m pip install -r requirements.txt
```

For a **new checkout**, this one-time command creates a local `.env` and generates a fresh signing key without printing it. It stops if the file already exists.

```sh
python -c "from pathlib import Path; from secrets import token_hex; from dotenv import set_key; p=Path('.env'); p.touch(mode=0o600, exist_ok=False); set_key(p, 'SECRET_KEY', token_hex(32))"
```

For an existing setup, keep your local settings and check the variables below against [the configuration template](../.env.example). Use a separate development environment. Keep credentials out of Git, logs, container images and browser code.

```sh
python app.py
```

Open `127.0.0.1:5000` over HTTP unless you changed `PORT`. The [local launcher](../app.py) binds to loopback. In a fresh guest session, choose **UofT → Load Sample Data → Generate Timetables**. The sample replaces the active course list.

### Configuration

| Variable | Where to set it | Purpose |
| --- | --- | --- |
| `SECRET_KEY` | Flask, all environments | Required at startup. Use a distinct random value per environment, at least 32 UTF-8 bytes. Keep it stable across restarts and replicas. |
| `DATABASE_URL` | Flask | PostgreSQL connection string for account registration, login and saved courses. Use a separate database for development. |
| `DB_CONNECT_TIMEOUT_SECONDS` | Flask | PostgreSQL connection timeout in whole seconds. Defaults to 5. |
| `APP_ENV` | Flask | Set to `production` on the HTTPS backend. If omitted, the app reads the legacy `FLASK_ENV` setting and otherwise uses `development`. |
| `SESSION_COOKIE_SECURE` | Flask | Use `false` only for local HTTP. Production forces secure cookies. |
| `SESSION_COOKIE_SAMESITE` | Flask | Defaults to `Lax`. The other supported setting is `Strict`. |
| `FLASK_DEBUG` | Local launcher | Off by default. Keep it disabled on hosted services. |
| `PORT` | Flask host | Local default 5000. The container defaults to 8000 and accepts the host’s port. |
| `NETLIFY_BACKEND_ORIGIN` | Netlify function runtime | Backend HTTPS origin only, without credentials, path or query string. |

For account features, provision a PostgreSQL database and set `DATABASE_URL` before starting Flask. The first database-backed request initializes the schema. The database role needs permission to create and update the application tables. The backend also needs outbound HTTPS for University of Toronto timetable lookups and academic calendar suggestions.

## Tests

Use an isolated development environment. Python tests use the installed dependencies. The JavaScript checks use the Node.js test runner with no package installation. Node.js 20 or newer is recommended.

```sh
python -B -m unittest discover -s tests -v
node --test tests/scheduler.test.cjs
node --test tests/storage.test.cjs
```

The [scheduler examples](../tests/scheduler.test.cjs) use synthetic meetings. The [storage checks](../tests/storage.test.cjs) simulate browser storage and network failures. The [account tests](../tests/test_security.py) render both forms and check session isolation with a mock database. Verify PostgreSQL, school lookup and browser sessions separately in staging.

## Backend deployment

The [Render Blueprint](../render.yaml) describes a Docker web service and managed PostgreSQL database. Review the configured plans, billing, data retention and backups before provisioning. The file requests free plans and enables deployment on commits. Confirm the deployment branch and trigger before connecting a repository.

1. Create a Blueprint from the intended repository and branch, or use a Python host that supports Docker or WSGI.
2. Verify the generated signing key meets the application requirements and the database connection comes from the intended database. Use host-managed secrets and HTTPS.
3. The [Dockerfile](../Dockerfile) starts Waitress with [`wsgi:app`](../wsgi.py). On a WSGI host, install [the requirements](../requirements.txt) and use the same entry point with the port supplied by the host.
4. Check `GET /health` on the backend. Expect HTTP 200 with `status` set to `ok`. This endpoint checks Flask availability only.
5. If the public site uses Netlify, retain a separate backend origin. Configure the public domain on Netlify.

## Netlify deployment

[Netlify configuration](../netlify.toml) publishes `frontend/` and serves `/static` directly. The [proxy function](../netlify/functions/backend-proxy.mjs) forwards `/`, `/health`, `/login`, `/register`, `/index`, `/logout` and `/api/*` to Flask. Flask renders the [HTML templates](../frontend/templates/).

1. Deploy the backend first. Configure the Netlify site from the same revision and set `NETLIFY_BACKEND_ORIGIN` for the function runtime. Keep the signing key and database connection on the backend.
2. Deploy the site and verify `/health` through Netlify. Confirm that the [browser scripts](../frontend/static/js/) and styles load.
3. On a staging database, use a test account to register, log in, look up a course, save a section and reload. Confirm that logging out removes account courses from view and that the previous guest plan is separate.

## Updating an existing deployment

Back up the database before a schema update. Coordinate both deploys from the same revision and reload open tabs after the switch. A stale client may lack the scope required by the server. Sign in again after a session cookie change. Open the login and registration pages through Flask or the proxy so each form receives its session token.

Only supported Werkzeug scrypt and PBKDF2 password hashes can sign in. For an unsupported legacy record, verify ownership independently and arrange a password reset. Guest plans stay in the local browser. Older browser data with unclear ownership is left untouched and is never automatically imported into an account.
