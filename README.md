# bible-api

Express API over a Redis Stack database of the Bible texts. Settings come from
the environment or a `.env` file in the working directory; see `.env.example`.

```sh
docker compose -f docker/docker-compose.yml up -d   # Redis Stack on 127.0.0.1:6379
npm start
npm test
```

The search tests need a real Redis Stack and are skipped without one. They
erase the database `TEST_REDIS_URL` names, so never point it at one you keep:

```sh
docker run -d --rm -p 127.0.0.1:6390:6379 redis/redis-stack-server
TEST_REDIS_URL=redis://127.0.0.1:6390 npm test
```

## +365 reminders

The app can subscribe to a daily Web Push reminder for the +365 plan
(`GET /v1/mais365/reminders/key`, `PUT` and `DELETE /v1/mais365/reminders`).
Every minute the API sends each subscription its reminder once its local time
has passed, unless that day was already read or reminded; one enabled after
that day's time first hears from it the next day. Only endpoints on the
browsers' push services (FCM, Apple, Mozilla, WNS) are accepted, and a
subscription whose sends fail seven days running is dropped.

After seven days without activity (`activeOn` in the `PUT` body: the last day a
plan day was read or the +365 page opened) one last message says the reminders
are stopping, and nothing more is sent until a later `activeOn` arrives. A `PUT`
without it counts as activity that day; a subscription stored before it existed
counts from its next reminder.

It needs a VAPID key pair, generated once and kept:

```sh
npx web-push generate-vapid-keys
```

Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (a `mailto:` or
`https:` contact) and restart. Without them the routes answer 503 and nothing is
sent. Subscriptions are stored in the Redis database after `DB_URL`'s (`/1` for
the default `/0`), or in `REMINDERS_DB_INDEX` when set, so a reimport does not
erase them, but they cannot be rebuilt either: keep Redis persistence on. If
`DB_URL` uses database 15, set `REMINDERS_DB_INDEX`; otherwise the API logs an
error at startup and leaves reminders off. Several API processes can share the
database: each day's send is claimed atomically, so it goes out once.
