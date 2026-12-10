#!/usr/bin/env bash
# Puts the Jobs dashboard's server side on the FreeSWITCH box, from the PC (Git Bash).
#
#   infra/jobs/deploy.sh            code + scraper + settings + image + runner service
#   infra/jobs/deploy.sh code       code only (the runner picks it up at the next start
#                                   of each job; the containers mount it read-only)
#
# Nothing here starts a job: a job runs on the server only once its "Run on server"
# switch is on. The runner is told about every job, and takes none until then.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SCRAPER="${MAPS_SCRAPER_SRC:-$REPO/../real-google-maps-scraper}"
HOST="${BSP_JOBS_HOST:-root@2.31.210.157}"
KEY="${BSP_JOBS_KEY:-$HOME/.ssh/hetzner_key}"
B=/opt/bestsoftphone-jobs
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20 "$HOST")
what="${1:-all}"

say() { printf '[deploy] %s\n' "$*"; }

say "code -> $B/code"
"${SSH[@]}" "mkdir -p $B/code $B/state $B/scraper && install -d -m 700 $B/secrets"
(
  cd "$REPO"
  tar -czf - \
    --exclude='__pycache__' --exclude='*.pyc' --exclude='*cookies*.txt' \
    --exclude='.venv' --exclude='.cache' --exclude='tmp' --exclude='reports' \
    --exclude='debug.log' --exclude='*.sqlite' --exclude='tests' --exclude='*.test.cjs' \
    workers/email-finder/email_finder workers/email-finder/prompts \
    workers/email-finder/form-answers.json workers/email-finder/requirements.txt \
    workers/maps-refresh workers/meta-ads workers/jobs infra/jobs email-hunt.txt
) | "${SSH[@]}" "tar -xzf - -C $B/code --no-same-owner"

[ "$what" = code ] && { say "done (code only)"; exit 0; }

say "Maps scraper -> $B/scraper (code only: no data, state, cookies or node_modules)"
(
  cd "$SCRAPER"
  tar -czf - \
    --exclude='./node_modules' --exclude='./data' --exclude='./data_prod' --exclude='./state' \
    --exclude='./coverage' --exclude='./probes' --exclude='./docs' --exclude='./tests' \
    --exclude='./android' --exclude='*.bak*' --exclude='*cookies*.txt' --exclude='*.png' \
    --exclude='*.log' .
) | "${SSH[@]}" "tar -xzf - -C $B/scraper --no-same-owner"
"${SSH[@]}" bash -s <<EOF
set -e
cd $B/scraper
sum=\$(sha256sum package-lock.json | cut -c1-16)
if [ ! -d node_modules ] || [ "\$(cat .lock-sum 2>/dev/null)" != "\$sum" ]; then
  echo "[deploy] installing the scraper's packages"
  docker run --rm -v $B/scraper:/s -w /s mcr.microsoft.com/playwright:v1.58.2-noble \
    npm ci --omit=dev --no-audit --no-fund --loglevel=error
  echo "\$sum" > .lock-sum
fi
EOF

say "settings -> $B/secrets (mode 600; values never printed)"
node "$REPO/infra/jobs/server-env.cjs" | "${SSH[@]}" "umask 077 && cat > $B/secrets/jobs.env"
if [ -f "$REPO/gcp-creds.json" ]; then
  "${SSH[@]}" "umask 077 && cat > $B/secrets/gcp-creds.json" < "$REPO/gcp-creds.json"
fi
"${SSH[@]}" "grep -c '=' $B/secrets/jobs.env | sed 's/^/[deploy] settings sent: /'"

say "image bestsoftphone/jobs-python:1 (built only when its recipe changed)"
"${SSH[@]}" bash -s <<EOF
set -e
cd $B/code/infra/jobs
sum=\$(cat Dockerfile.python requirements-server.txt | sha256sum | cut -c1-16)
if ! docker image inspect bestsoftphone/jobs-python:1 >/dev/null 2>&1 || [ "\$(cat $B/.image-sum 2>/dev/null)" != "\$sum" ]; then
  nice -n 15 docker build -q -t bestsoftphone/jobs-python:1 -f Dockerfile.python .
  echo "\$sum" > $B/.image-sum
fi
EOF

say "runner service"
"${SSH[@]}" bash -s <<EOF
set -e
install -m 644 $B/code/infra/jobs/bsp-jobs-runner.service /etc/systemd/system/bsp-jobs-runner.service
systemctl daemon-reload
systemctl enable --quiet bsp-jobs-runner
systemctl restart bsp-jobs-runner
sleep 3
systemctl is-active bsp-jobs-runner
tail -n 3 $B/runner.log
EOF
say "done"
