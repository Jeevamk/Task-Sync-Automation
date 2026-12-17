# Task Sync Automation

Keeps **Trello, Google Sheets and Slack** in sync, so a team updates a task once and everyone sees it.

Move a card in Trello, and the tracking sheet is updated and a message appears in the task's Slack thread. Every evening, a second workflow posts an AI-written summary of the day.

**Built with:** NestJS · TypeScript · MongoDB · n8n · Google Gemini

> A personal project. The n8n workflows are described below, but their exports are not in this repository because they contain account-specific settings.

## How it works

```mermaid
flowchart LR
    T[Trello] -->|signed webhook| B[NestJS API]
    B -->|one transaction| D[(MongoDB<br/>task + history + outbox)]
    D -->|outbox sender| N[n8n]
    N --> G[Google Sheets]
    N --> S[Slack]
    N -->|Slack thread ID| B
```

1. Trello calls the API when a card changes, and the API verifies the signature.
2. The task, its history and an outbox event are saved in one MongoDB transaction.
3. The outbox sends the event to n8n in a signed request, and retries if that fails.
4. n8n updates the sheet, adds a history row and posts to Slack.
5. n8n sends the Slack thread ID back, so later updates go into the same thread.

The backend owns the rules and the data. n8n owns the integrations, so a new one can be added without changing the backend.

## Features

- Syncs card moves, assignments, due dates, titles, descriptions, comments and archiving
- Keeps a full history of who changed what, and when
- Flags moves that break the team's workflow rules, and counts reopened tasks
- Creates Trello cards in bulk from a Google Sheet (coordinators only)
- Finds completed, stuck and overdue tasks for the daily summary

## Handling failures

| What can go wrong | What happens |
| --- | --- |
| Trello sends the same event twice | A unique index on the event ID rejects the second one |
| Someone sends a fake webhook | The signature does not match, so the API returns 401 |
| n8n is down | The event stays in the outbox and is sent up to 8 times, with a longer wait each time |
| Every attempt fails | The event is marked as failed and the error is stored |
| The AI model is unavailable | The backend's plain report is posted instead |

**Known limits**

- Delivery is at-least-once, so a retry can occasionally repeat a Slack message or history row.
- Failed events have to be requeued by hand.
- Editing a row in the sheet does not update Trello. Trello is the source of truth.

## n8n workflows

**Event delivery** runs for each task change:

`Webhook → Verify signature → Prepare → Update Tasks sheet → Append History → Post to Slack → Save thread to backend`

**Daily AI summary** runs at 6 PM:

`Schedule → Get task facts → Write summary (Gemini) → Post to Slack`

The backend works out the numbers and the AI only puts them into words.

## API

| Endpoint | Used by | Protected by |
| --- | --- | --- |
| `POST /webhooks/trello` | Trello | HMAC-SHA1 signature |
| `POST /webhooks/sheets/import` | Google Apps Script | `X-Sync-Secret` header |
| `PATCH /internal/tasks/:id/delivery` | n8n | `X-Api-Key` header |
| `GET /internal/summary/daily` | n8n | `X-Api-Key` header |
| `GET /health` | Monitoring | Public |

## How to open and run it

### What you need

- Node.js 24 or later (the backend runs on 22, but recent n8n versions need 24)
- A MongoDB replica set. MongoDB Atlas works; a standalone server does not, because the app uses transactions
- [ngrok](https://ngrok.com), so that Trello can reach your computer
- A Trello board with five lists, a Google Sheet and a Slack app

### First-time setup

```powershell
npm install
npm install -g n8n
Copy-Item .env.example .env
```

1. Fill in `.env`. Set `PUBLIC_BASE_URL` to your ngrok address.
2. Create `config/project.json` with the Trello board, its five lists, the sheet, the Slack channel and the team.

### Start it

Use three terminals and keep them all open.

**Terminal 1: n8n**

```powershell
$env:NODE_FUNCTION_ALLOW_BUILTIN = "crypto"
n8n start
```

The "Verify signature" step needs the `crypto` setting.

**Terminal 2: backend**

```powershell
npm run start:dev
```

**Terminal 3: ngrok**

```powershell
ngrok http --url=<your-ngrok-domain> 3000
```

The first time only, save the project and register the Trello webhook from a fourth terminal, while the other three are running:

```powershell
npm run setup:project
npm run trello:webhook -- register
```

### Open it

| Address | What you see |
| --- | --- |
| `http://localhost:3000/health` | `"status": "ok"` when MongoDB and n8n both respond |
| `http://localhost:5678` | The n8n editor, with the workflows and their past runs |

To try it, move a card on the Trello board. The sheet row changes and a message appears in Slack.

`docker-compose.yml` can run MongoDB and n8n instead, with `docker compose up -d`.

## Project structure

```text
src/
├── config/        # checks the settings at startup
├── database/      # MongoDB schemas, indexes and transactions
├── common/        # API key guards and background work
└── modules/
    ├── webhooks/  # receives and verifies Trello events
    ├── tasks/     # the single place where a task changes
    ├── outbox/    # sends events to n8n, with retries
    ├── sheets/    # creates Trello cards from a sheet
    ├── internal/  # endpoints for n8n, and the daily summary
    ├── trello/    # Trello API client
    └── health/    # health check
scripts/           # project setup and webhook registration
```

## What I would add next

- A Slack alert when an n8n workflow fails
- Duplicate checks inside n8n, using the event ID
- A job that resends failed events when the error was temporary
