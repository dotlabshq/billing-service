#!/usr/bin/env bash
# Billing end-to-end smoke test — exercises every `dtab billing` command plus the
# invoice/payment tail, from empty to a paid invoice. Safe to run repeatedly: every
# code is suffixed with a timestamp so it never collides.
#
#   export DTAB_URL="https://dtab.local.dotlabs.dev"
#   dtab login && dtab use <org>
#   ./projects/billing-service/scripts/billing-demo.sh
#
# Requires: an active `dtab login` + `dtab use <org>`. Reads DTAB_URL from the env.
set -euo pipefail

S=$(date +%s)                       # unique suffix so re-runs never clash
METRIC="api_calls_$S"
PLAN="pro_$S"
pass() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
step() { printf '\n\033[1m▶ %s\033[0m\n' "$1"; }

step "0. Who am I / active org"
dtab whoami | sed 's/^/  /'

step "1. Metric — define a billable meter (sum aggregation)"
dtab billing metrics create --code "$METRIC" --name "API Calls" --agg sum --unit requests
pass "metric $METRIC"

step "2. Plan — \$29.00 base + \$0.02 per call"
dtab billing plans create --code "$PLAN" --name "Pro $S" --currency USD --base 29.00 --charge "$METRIC:0.02"
dtab billing plans get "$PLAN"
pass "plan $PLAN"

step "3. Customer + subscription"
# `create` prints a human summary (not JSON) — so we create, then find the row by
# its unique email in the JSON list.
EMAIL="demo+$S@example.com"
dtab customers create --name "Demo Co $S" --email "$EMAIL" >/dev/null
CUST=$(dtab customers ls -o json | node -pe "JSON.parse(require('fs').readFileSync(0)).find(c=>c.email==='$EMAIL').id")
dtab billing subs create --customer "$CUST" --plan "$PLAN"
SUB=$(dtab billing subs ls -o json | node -pe "JSON.parse(require('fs').readFileSync(0)).find(s=>s.planCode==='$PLAN').shortId")
pass "customer $CUST → subscription $SUB"

step "4. Usage — record 100/250/50, then a duplicate txn (must be ignored)"
dtab billing usage record --subscription "$SUB" --metric "$METRIC" --quantity 100 --txn "t1-$S" >/dev/null
dtab billing usage record --subscription "$SUB" --metric "$METRIC" --quantity 250 --txn "t2-$S" >/dev/null
dtab billing usage record --subscription "$SUB" --metric "$METRIC" --quantity 50  --txn "t3-$S" >/dev/null
dtab billing usage record --subscription "$SUB" --metric "$METRIC" --quantity 9999 --txn "t1-$S" >/dev/null  # dup → no-op
N=$(dtab billing usage ls --subscription "$SUB" -o json | node -pe 'JSON.parse(require("fs").readFileSync(0)).length')
[ "$N" = "3" ] && pass "3 usage events (duplicate txn correctly ignored)" || { echo "  ✗ expected 3 events, got $N"; exit 1; }

step "5. Rating preview — base 29.00 + (sum 400 × 0.02 = 8.00) = 37.00"
dtab billing usage rate --subscription "$SUB"
TOTAL=$(dtab billing usage rate --subscription "$SUB" -o json | node -pe 'JSON.parse(require("fs").readFileSync(0)).totalCents')
[ "$TOTAL" = "3700" ] && pass "rated total = 3700 cents (\$37.00)" || { echo "  ✗ expected 3700, got $TOTAL"; exit 1; }

step "6. Close — rate the period → finalized invoice, roll to next month"
dtab billing close --subscription "$SUB" --force
# Idempotency: a plain cron re-run (no --force) sees the rolled period is not yet due
# and skips it → no second invoice.
REASON=$(dtab billing close --subscription "$SUB" -o json | node -pe 'const r=JSON.parse(require("fs").readFileSync(0)); (r.skipped[0]&&r.skipped[0].reason)||"(unexpectedly closed again)"')
[ "$REASON" = "not_due" ] && pass "cron re-run skips the rolled period (not_due) — exactly one invoice per period" || { echo "  ✗ expected not_due, got $REASON"; exit 1; }

step "7. Invoice — find it and pay it in full"
IREF=$(dtab inv ls -o json | node -pe "JSON.parse(require('fs').readFileSync(0)).find(i=>i.customerId==='$CUST').id")
dtab inv get "$IREF" | grep -iE 'status|total|balance' | sed 's/^/  /'
dtab inv pay "$IREF" --amount 37.00 --method bank --ref "PAY-$S"
STATUS=$(dtab inv ls -o json | node -pe "JSON.parse(require('fs').readFileSync(0)).find(i=>i.id==='$IREF').status")
[ "$STATUS" = "paid" ] && pass "invoice $IREF is PAID (balance 0)" || { echo "  ✗ expected paid, got $STATUS"; exit 1; }

printf '\n\033[32m✔ Billing end-to-end passed.\033[0m  metric=%s plan=%s sub=%s invoice=%s\n' "$METRIC" "$PLAN" "$SUB" "$IREF"
