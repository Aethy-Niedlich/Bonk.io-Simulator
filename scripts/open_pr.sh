#!/usr/bin/env bash
# Open a pull request with this simulator on Aethy-Niedlich/Test-Repository.
#
# The repo is currently EMPTY (no branches), so "the whole simulator" becomes the
# first commit on a branch called `add-bonkio-sim`; `main` stays untouched and the
# PR is the merge into it. Re-runnable.
#
#   ./scripts/open_pr.sh                 # uses the gh CLI if available
#   ./scripts/open_pr.sh --token ghp_xx  # or a personal access token
#
# Needs: git, and EITHER `gh` (logged in) OR a token with `repo` scope
# (classic) / `Contents: write` + `Pull requests: write` (fine-grained).
set -euo pipefail

OWNER="Aethy-Niedlich"
REPO="Test-Repository"
BRANCH="add-bonkio-sim"
BASE="main"
TITLE="Add the bonk.io physics simulator"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

TOKEN=""
if [[ "${1:-}" == "--token" ]]; then TOKEN="${2:?--token needs a value}"; fi
[[ -n "$TOKEN" ]] || TOKEN="${GITHUB_TOKEN:-}"

remote_url() {
  if [[ -n "$TOKEN" ]]; then
    echo "https://x-access-token:${TOKEN}@github.com/${OWNER}/${REPO}.git"
  else
    echo "https://github.com/${OWNER}/${REPO}.git"
  fi
}

echo "==> repo: ${OWNER}/${REPO}  branch: ${BRANCH} -> ${BASE}"

# 1. stage the tree (the proprietary bonk.io client files are git-ignored: see
#    .gitignore / README "Licence / attribution").
git rev-parse --git-dir >/dev/null 2>&1 || git init -q
git checkout -q -B "$BRANCH"
git add -A
if ! git diff --cached --quiet; then
  git -c user.name="${GIT_AUTHOR_NAME:-simulator}" \
      -c user.email="${GIT_AUTHOR_EMAIL:-simulator@example.com}" \
      commit -q -m "$TITLE"
fi
echo "==> $(git ls-files | wc -l) files staged, $(git rev-list --count HEAD) commit(s)"

# 2. guard: never publish bonk.io's client files
if git ls-files | grep -qE '^engine/(vendor|bundle|dump_step)'; then
  echo "REFUSING: bonk.io client files are tracked. Check .gitignore." >&2
  exit 1
fi

# 3. push
git remote remove origin 2>/dev/null || true
git remote add origin "$(remote_url)"
echo "==> pushing"
git push -u origin "$BRANCH" 2>&1 | sed 's/x-access-token:[^@]*@/x-access-token:***@/g'

# 4. open the PR
BODY_FILE="$(mktemp)"
cat > "$BODY_FILE" <<'BODY'
Adds a headless simulator built on bonk.io's own physics, plus the tooling to run
and embed it.

**What this is**
- `engine/` — bonk.io's real `Physics`/`Map` classes running headlessly in Node
  (no re-implementation), a vectorised env, and gamemodes: classic, grapple,
  death arrows, arrows, VTOL, football.
- `engine/bridge.mjs` — line-delimited JSON over stdio, so a bot in any language
  can drive it. `rl/bonkio_env.py` is the reference Python client.
- `rl/` — reference PPO trainer and evaluation scripts. Reference only; nothing in
  `engine/` depends on them.
- `server.mjs` + `web/` — a 30 Hz live player.
- `docs/` — measured constants, map/joint formats, per-mode observations, and
  `EMBEDDING.md` (Node / Python / JSON-bridge / single-file-bundle recipes).

**Licensing note**
bonk.io's client is © Chaz and is **not** in this commit. `engine/vendor/`,
`engine/bundle/` and `engine/dump_step.js` are all derived from it and are
git-ignored; `node scripts/fetch_assets.mjs && npm run build:web` produces them
locally. See README → "Licence / attribution".

**Verification**
- `npm test` → 70 checks, green.
- Verified from a fresh clone: `npm install && npm run build:web && npm test` → 70/70.
- Python: `pip install -e .` then `import bonkio_sim`.

**Getting the client files**
The community mirror may be gone or may serve a newer, obfuscated build that
cannot boot. `scripts/fetch_assets.mjs` detects that and refuses to overwrite a
working engine. If you have `alpha2s.js` + `Box2DModuleGJMod.js`, use
`npm run fetch -- --from <dir>`. A build with no readable boot anchor will fetch
but not run; that is a property of the downloaded client, not of this code.
BODY

if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh pr create --repo "$OWNER/$REPO" --base "$BASE" --head "$BRANCH" \
    --title "$TITLE" --body-file "$BODY_FILE"
  rm -f "$BODY_FILE"
  exit 0
fi

if [[ -z "$TOKEN" ]]; then
  cat <<EOF

Pushed branch '${BRANCH}'. To open the PR, either:
  * open this URL:  https://github.com/${OWNER}/${REPO}/compare/${BASE}...${BRANCH}?expand=1
  * or re-run with a token:  $0 --token <PAT>
EOF
  rm -f "$BODY_FILE"
  exit 0
fi

echo "==> opening PR via API"
python3 - "$OWNER" "$REPO" "$BRANCH" "$BASE" "$TITLE" "$BODY_FILE" "$TOKEN" <<'PY'
import json, sys, urllib.request, urllib.error
owner, repo, head, base, title, body_file, token = sys.argv[1:8]
body = open(body_file).read()
req = urllib.request.Request(
    f"https://api.github.com/repos/{owner}/{repo}/pulls",
    data=json.dumps({"title": title, "head": head, "base": base, "body": body}).encode(),
    headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
             "Content-Type": "application/json", "User-Agent": "bonkio-sim"},
    method="POST")
try:
    with urllib.request.urlopen(req) as r:
        print("PR opened:", json.load(r)["html_url"])
except urllib.error.HTTPError as e:
    print("PR creation failed:", e.code, e.read().decode()[:400])
    sys.exit(1)
PY
rm -f "$BODY_FILE"
