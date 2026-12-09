"""Generate a fictional bank transaction export for the cash dashboard demo.

Everything here is made up: the company, the accounts, the customers and the
amounts. The output looks like a typical daily bank CSV export so the dashboard
can be pointed at a real one later.

Usage:
    python3 scripts/generate_demo_data.py            # writes data/bank_transactions.csv
    python3 scripts/generate_demo_data.py --seed 7   # a different random history
"""

import argparse
import csv
import json
import datetime as dt
import math
import random
from pathlib import Path

START = dt.date(2025, 1, 2)
END = dt.date(2025, 11, 28)

ACCOUNTS = {
    "Operating x4410": 2_400_000.00,
    "Payroll x7732": 150_000.00,
    "Reserve x1198": 3_000_000.00,
}

CUSTOMERS = [f"CUST {n}" for n in range(1001, 1061)]
VENDORS = [
    "FUEL SUPPLY CO", "TIRE AND FLEET PARTS", "WAREHOUSE SERVICES LLC", "TELEMATICS SAAS",
    "INSURANCE PREMIUM", "IT SERVICES GROUP", "OFFICE SUPPLY", "MAINTENANCE CONTRACTORS",
    "CLOUD HOSTING", "LEGAL SERVICES", "UTILITIES", "FREIGHT BROKER PARTNER",
]


def business_days(start, end):
    d = start
    while d <= end:
        if d.weekday() < 5:
            yield d
        d += dt.timedelta(days=1)


def first_business_day(year, month):
    d = dt.date(year, month, 1)
    while d.weekday() >= 5:
        d += dt.timedelta(days=1)
    return d


def nearest_business_day(d):
    while d.weekday() >= 5:
        d += dt.timedelta(days=1)
    return d


def build_transactions(rng):
    tx = []  # (date, account, description, amount) ; amount > 0 credit, < 0 debit

    def add(date, account, desc, amount):
        tx.append((date, account, desc, round(amount, 2)))

    days = list(business_days(START, END))
    n_days = len(days)

    for i, d in enumerate(days):
        growth = 1 + 0.18 * i / n_days                         # steady growth through the year
        season = 1 + 0.10 * math.sin((d.timetuple().tm_yday / 365) * 2 * math.pi - 1.2)
        month_end_push = 1.35 if d.day >= 26 else 1.0          # customers pay near month end

        # Customer receipts: several ACH and wire credits a day
        for _ in range(rng.randint(3, 7)):
            amt = rng.lognormvariate(math.log(27_500), 0.55) * growth * season * month_end_push
            kind = "WIRE IN" if amt > 70_000 else "ACH CREDIT"
            add(d, "Operating x4410", f"{kind} {rng.choice(CUSTOMERS)} INV PMT", amt)

        # Card settlements: one batch a day
        add(d, "Operating x4410", "CARD SETTLEMENT BATCH",
            rng.gauss(14_000, 3_000) * growth * season)

        # Vendor payment runs on Tuesday and Thursday
        if d.weekday() in (1, 3):
            for _ in range(rng.randint(6, 11)):
                amt = rng.lognormvariate(math.log(21_500), 0.7) * growth
                add(d, "Operating x4410", f"ACH DEBIT {rng.choice(VENDORS)}", -amt)

        # Bank fees on the last business day of the month
        nxt = d + dt.timedelta(days=1)
        while nxt.weekday() >= 5:
            nxt += dt.timedelta(days=1)
        if nxt.month != d.month:
            add(d, "Operating x4410", "ANALYSIS SERVICE CHARGE", -rng.uniform(1_800, 2_600))
            add(d, "Reserve x1198", "INTEREST CREDIT", ACCOUNTS["Reserve x1198"] * 0.042 / 12)

    # Payroll every other Friday: fund the payroll account, then pay
    payday = dt.date(2025, 1, 10)
    run = 0
    while payday <= END:
        gross = 560_000 * (1 + 0.006 * run) * rng.uniform(0.98, 1.03)
        fund_day = payday - dt.timedelta(days=1)
        add(fund_day, "Operating x4410", "BOOK TRANSFER TO PAYROLL x7732", -gross)
        add(fund_day, "Payroll x7732", "BOOK TRANSFER FROM OPERATING x4410", gross)
        add(payday, "Payroll x7732", "PAYROLL DIRECT DEPOSIT BATCH", -gross * 0.71)
        add(payday, "Payroll x7732", "PAYROLL TAX REMITTANCE", -gross * 0.29)
        payday += dt.timedelta(days=14)
        run += 1

    # Monthly rent and loan interest; quarterly principal and estimated taxes
    for month in range(1, 12):
        add(first_business_day(2025, month), "Operating x4410", "ACH DEBIT FACILITIES LEASE", -185_000)
        add(nearest_business_day(dt.date(2025, month, 15)), "Operating x4410",
            "LOAN INTEREST PMT TERM LOAN", -96_000)
    for month in (3, 6, 9):
        add(nearest_business_day(dt.date(2025, month, 28)), "Operating x4410",
            "LOAN PRINCIPAL PMT TERM LOAN", -750_000)
    for month, day in ((4, 15), (6, 16), (9, 15)):
        add(nearest_business_day(dt.date(2025, month, day)), "Operating x4410",
            "EFTPS FEDERAL TAX PAYMENT", -rng.uniform(420_000, 520_000))

    tx.sort(key=lambda t: (t[0], t[1], -t[3]))
    return tx


def add_sweeps(tx):
    """Sweep excess operating cash to the reserve account at day end, and back when short."""
    target_low, target_high = 1_500_000, 3_500_000
    bal = dict(ACCOUNTS)
    out = []
    by_day = {}
    for t in tx:
        by_day.setdefault(t[0], []).append(t)
    for d in sorted(by_day):
        for t in by_day[d]:
            bal[t[1]] += t[3]
            out.append(t)
        op = bal["Operating x4410"]
        if op > target_high:
            amt = round(op - 2_500_000, 2)
            out.append((d, "Operating x4410", "ZBA SWEEP TO RESERVE x1198", -amt))
            out.append((d, "Reserve x1198", "ZBA SWEEP FROM OPERATING x4410", amt))
            bal["Operating x4410"] -= amt
            bal["Reserve x1198"] += amt
        elif op < target_low and bal["Reserve x1198"] > 1_000_000:
            amt = round(min(2_500_000 - op, bal["Reserve x1198"] - 1_000_000), 2)
            out.append((d, "Reserve x1198", "ZBA SWEEP TO OPERATING x4410", -amt))
            out.append((d, "Operating x4410", "ZBA SWEEP FROM RESERVE x1198", amt))
            bal["Operating x4410"] += amt
            bal["Reserve x1198"] -= amt
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent.parent / "data" / "bank_transactions.csv"))
    args = ap.parse_args()

    rng = random.Random(args.seed)
    tx = add_sweeps(build_transactions(rng))

    bal = dict(ACCOUNTS)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    with open(args.out, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["Date", "Account", "Description", "Debit", "Credit", "Balance"])
        for d, acct, desc, amt in tx:
            bal[acct] += amt
            w.writerow([d.isoformat(), acct, desc,
                        f"{-amt:.2f}" if amt < 0 else "",
                        f"{amt:.2f}" if amt > 0 else "",
                        f"{bal[acct]:.2f}"])
    # Same data as a script file, so index.html also works when opened directly (no web server).
    js_path = Path(args.out).with_name("demo_data.js")
    js_path.write_text("window.DEMO_CSV = " + json.dumps(Path(args.out).read_text()) + ";\n")
    print(f"Wrote {len(tx)} transactions to {args.out} and {js_path.name}")
    for a, b in bal.items():
        print(f"  {a}: {b:,.2f}")


if __name__ == "__main__":
    main()
