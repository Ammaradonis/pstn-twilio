# Jobs: PC or server

The Jobs dashboard (`/jobs` in the Twilio console, owner only) lists every background job that runs on the PC. Four of them can move to the FreeSWITCH server (Hetzner) to take their memory load off the PC: the email finder, the Maps refresh, opening hours and Meta ads. **A job runs on the server only while its "Run on server" switch is on.** Phone jobs (FB groups, WhatsApp, Instagram DMs, IG bio links) stay on the PC, because the Galaxy A20e is plugged in there.

## How a switch moves a job

Each side has a runner that asks the API for the job's lease every minute (`POST /api/jobs/runner/:job/lease`, with the email finder's worker token). The lease goes only to the side the switch names, and only once the other side has let go of it, so a job never runs in two places.

- **PC → server:** the PC runner stops the job, copies its progress files to the server (`tar | ssh`, the paths in `jobs.json` → `state`), and releases the lease. The server runner then starts the job's container.
- **Server → PC:** the server runner stops the container and releases the lease. The PC runner fetches the progress back, then starts the job.

If the API is unreachable, each side keeps the job where it last ran. A PC job keeps running on the PC.

## Files

| File                          | What it is                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `jobs.json`                   | The jobs: PC command, progress files, server container (image, command, memory cap, how often it runs).              |
| `run-job.cjs`                 | The PC runner. The scheduled tasks start `node run-job.cjs <job>`. `--once` asks the API once and prints the answer. |
| `install-tasks.ps1`           | Points the four scheduled tasks at the runner (`-Undo` restores the old actions).                                    |
| `../../infra/jobs/runner.cjs` | The server runner (systemd `bsp-jobs-runner`). It manages only its own `bsp-job-*` containers.                       |
| `../../infra/jobs/deploy.sh`  | Copies the code, the Maps scraper and the settings to the server, builds the Python image, and installs the runner.  |

## On the server

- The containers are capped in memory and CPU, run at a low CPU weight, and are the first thing the kernel kills when memory runs out. A job starts only when the box has its memory free plus 1 GB to spare, so FreeSWITCH calls come first.
- The jobs run **signed out**. No Google, Facebook or Instagram login leaves the PC (`server-env.cjs` sends only the settings the jobs need), and the email finder runs without the Galaxy (`EMAIL_FINDER_ROLE=research`). While the email finder is on the server, the PC keeps a small phone-only part running (`EMAIL_FINDER_ROLE=phone`) for the FB groups run and the WhatsApp sender.
- Meta ads uploads its evidence (which starts the Meta-ad emails) but doesn't colour the matching rows blue, and it keeps the school list it was handed.

Logs: `.cache/jobs/run-job.log` on the PC, `/opt/bestsoftphone-jobs/runner.log` on the server, and `docker logs bsp-job-<job>`.
