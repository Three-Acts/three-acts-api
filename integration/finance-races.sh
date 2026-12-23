# Sourced by postgres.sh. The same payment reaching the database from several
# sessions at once: duplicate notices, a paid and an expired result, refunds in
# either order and two scheduled checks. Real sessions, so the row locks decide.

finance_race_database=fixture_courses

race_sql() { db "$finance_race_database" --tuples-only --no-align "$@"; }

# Holds a lock in one session while the others queue behind it, then lets go.
race() {
  local lock="$1" waiting="$2" statement pids=() holder
  shift 2
  race_sql -c "begin; $lock; select pg_sleep(1.5); commit;" >/dev/null &
  holder=$!
  sleep 0.4
  for statement in "$@"; do
    race_sql -c "set role service_role; $statement" >/dev/null 2>>"$scratch/races.log" &
    pids+=($!)
  done
  sleep 0.4
  local queued
  queued="$(race_sql -c "select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")"
  [[ "$queued" -ge "$waiting" ]] || { printf 'Only %s sessions raced.\n' "$queued" >&2; return 1; }
  wait "$holder"
  # A result that loses the race may be refused. The assertions that follow
  # decide whether what was stored is right.
  for statement in "${pids[@]}"; do wait "$statement" || true; done
}

race_expect() {
  local actual
  actual="$(race_sql -c "$1")"
  [[ "$actual" == "$2" ]] || { printf 'Race check failed: expected %s, got %s for %s\n' "$2" "$actual" "$1" >&2; cat "$scratch/races.log" >&2; return 1; }
}

race_item=7a000000-0000-4000-8000-000000000001
race_sql <<SQL
create function public.race_reserve(payment uuid, key text) returns jsonb language sql security definer as \$\$
  select public.finance_reserve_checkout(payment, 'fixture/race', 'fixture', md5(key) || md5(key), repeat('b', 64), 'guest', 2500, 'zar', 'RACE-' || key,
    jsonb_build_object('mode', 'live', 'customer', '{"updateProfile":true,"marketingOptIn":false}'::jsonb,
      'order', jsonb_build_object('order_number', 'RACE-' || key, 'customer_email', 'race-' || key || '@example.test', 'customer_name', 'Race',
        'payment_method', 'card', 'currency', 'ZAR', 'total', 25, 'subtotal', 25, 'item_count', 1, 'items', '[]', 'customer_phone', '')),
    jsonb_build_array(jsonb_build_object('id', '$race_item', 'slug', 'race', 'unitAmountMinor', 2500, 'currency', 'zar', 'quantity', 1, 'preorder', false)), null);
\$\$;
grant execute on function public.race_reserve(uuid, text) to service_role;
insert into public.products (id, slug, title, price, currency, inventory, availability, publish_status, published_data)
  values ('$race_item', 'race', 'Race', 25, 'ZAR', 10, 'in_stock', 'published',
    '{"title":"Race","slug":"race","price":25,"currency":"ZAR","inventory":10,"availability":"in_stock"}');
SQL

race_id() { printf '7a000000-0000-4000-8000-0000000000%02d' "$1"; }
race_settle() { printf "select public.finance_settle_checkout('fixture/race', '%s', 'fixture', '%s', 2500, 'zar', '%s')" "$(race_id "$1")" "$2" "$3"; }
race_hold() { printf "select from public.finance_checkout_attempts where id = '%s' for update" "$(race_id "$1")"; }
race_stock="select inventory::int from public.products where id = '$race_item'"

# One key submitted eight times reserves one unit, once.
statements=()
for n in 1 2 3 4 5 6 7 8; do statements+=("select public.race_reserve('$(race_id "$n")', 'same')"); done
race "select pg_advisory_xact_lock(hashtextextended('finance:fixture/race:' || md5('same') || md5('same'), 0))" 8 "${statements[@]}"
race_expect "select count(*) from public.finance_checkout_attempts where site_key = 'fixture/race'" 1
race_expect "$race_stock" 9

# Eight copies of one paid notice make one order and count one purchase.
race_sql -c "select public.race_reserve('$(race_id 11)', 'paid')" >/dev/null
statements=()
for n in 1 2 3 4 5 6 7 8; do statements+=("$(race_settle 11 race_paid paid)"); done
race "$(race_hold 11)" 8 "${statements[@]}"
race_expect "select count(*) || ' ' || sum(total)::int from public.orders where payment_attempt_id = '$(race_id 11)'" '1 25'
race_expect "select total_orders::int || ' ' || lifetime_value::int from public.customers where email = 'race-paid@example.test'" '1 25'

# Paid and expired at once: an order that keeps its stock, or released stock and
# the money listed for a person. Never both. Run with each one first in line.
for round in 1 2; do
  payment=$((20 + round))
  race_sql -c "select public.race_reserve('$(race_id "$payment")', 'both$round')" >/dev/null
  before="$(race_sql -c "$race_stock")"
  paid="$(race_settle "$payment" "race_both$round" paid)"
  expired="$(race_settle "$payment" "race_both$round" expired)"
  if [[ "$round" == 1 ]]; then statements=("$paid" "$expired" "$paid" "$expired"); else statements=("$expired" "$paid" "$expired" "$paid"); fi
  race "$(race_hold "$payment")" 4 "${statements[@]}"
  race_expect "select case
      when a.status = 'paid' then (select count(*) = 1 from public.orders where payment_attempt_id = a.id) and ($race_stock) = $before
      else (select count(*) = 0 from public.orders where payment_attempt_id = a.id) and ($race_stock) = $before + 1
        and a.recovery_issue = 'late_payment' and a.late_payment_at is not null
    end from public.finance_checkout_attempts a where a.id = '$(race_id "$payment")'" t
done

# A refund that succeeded, then failed. Both arriving at once, in either order
# and repeated, end with nothing returned. Repeats of one success count once.
race_refund() {
  printf "select public.finance_record_refund('fixture/race', '%s', 'fixture', 'race_paid', 2500, 'zar', '%s', 1000, '%s')" "$(race_id 11)" "$1" "$2"
}
statements=()
for n in 1 2 3 4; do statements+=("$(race_refund race_re1 succeeded)"); done
race "$(race_hold 11)" 4 "${statements[@]}"
race_expect "select refunded_total::int || ' ' || payment_status from public.orders where payment_attempt_id = '$(race_id 11)'" '10 partially_refunded'
race "$(race_hold 11)" 4 "$(race_refund race_re1 failed)" "$(race_refund race_re1 succeeded)" "$(race_refund race_re1 failed)" "$(race_refund race_re1 succeeded)"
race_expect "select refunded_total::int || ' ' || payment_status from public.orders where payment_attempt_id = '$(race_id 11)'" '0 paid'
race "$(race_hold 11)" 2 "$(race_refund race_re2 failed)" "$(race_refund race_re2 succeeded)"
# A failure that arrives first stays final.
race_sql -c "set role service_role; $(race_refund race_re3 failed); $(race_refund race_re3 succeeded)" >/dev/null
race_expect "select count(*) from public.finance_refunds where refund_reference = 'race_re3' and provider_status = 'succeeded'" 0

# Two scheduled checks that overlap never take the same payment.
for n in 31 32 33 34 35 36; do
  race_sql -c "select public.race_reserve('$(race_id "$n")', 'due$n')" >/dev/null
done
race_sql -c "update public.finance_checkout_attempts set created_at = now() - interval '2 hours', recovery_after = null
  where site_key = 'fixture/race' and order_number like 'RACE-due%'" >/dev/null
race_sql -c "update public.finance_checkout_attempts set recovery_after = now() + interval '1 day'
  where site_key = 'fixture/race' and order_number not like 'RACE-due%'" >/dev/null
# The first keeps its claim uncommitted while the second claims.
race_sql -c "begin; set local role service_role;
  select attempt_id from public.finance_claim_recovery('fixture/race'); select pg_sleep(1); commit;" >"$scratch/claim-first" &
first=$!
sleep 0.4
race_sql -c "set role service_role; select attempt_id from public.finance_claim_recovery('fixture/race')" >"$scratch/claim-second"
wait "$first"
claimed="$(grep -h '^7a' "$scratch/claim-first" "$scratch/claim-second")"
[[ "$(wc -l <<<"$claimed")" -eq 6 && "$(sort -u <<<"$claimed" | wc -l)" -eq 6 ]] || { printf 'Two checks shared a claim:\n%s\n' "$claimed" >&2; exit 1; }

race_sql -c 'drop function public.race_reserve(uuid, text)' >/dev/null
printf 'Verified duplicate, conflicting and out-of-order payment results and overlapping checks.\n'
