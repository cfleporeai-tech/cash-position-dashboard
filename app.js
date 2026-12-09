// Daily cash position dashboard.
// Reads a bank transaction CSV (Date, Account, Description, Debit, Credit, Balance),
// classifies each line by its description, and builds the views. No libraries.

"use strict";

// ---------- Classification rules (first match wins) ----------
// Transfers between our own accounts are tagged so they net out of inflows and outflows.
const RULES = [
  [/TRANSFER|SWEEP/i, "Internal transfer"],
  [/PAYROLL/i, "Payroll"],
  [/LEASE|RENT/i, "Rent and facilities"],
  [/LOAN (INTEREST|PRINCIPAL)/i, "Debt service"],
  [/EFTPS|TAX PAYMENT/i, "Taxes"],
  [/SERVICE CHARGE|FEE/i, "Bank fees"],
  [/INTEREST CREDIT/i, "Interest income"],
  [/CARD SETTLEMENT/i, "Card settlements"],
  [/ACH CREDIT|WIRE IN|DEPOSIT/i, "Customer receipts"],
  [/ACH DEBIT|WIRE OUT|CHECK/i, "Vendor payments"],
];
const RUN_RATE = new Set(["Customer receipts", "Card settlements", "Vendor payments", "Other inflows", "Other outflows"]);
const DAY = 86400000;

// ---------- Formatting ----------
const fmtFull = (v) => (v < 0 ? "-$" : "$") + Math.abs(Math.round(v)).toLocaleString("en-US");
// Accounting style for tables: outflows in parentheses, no color (an outflow isn't an error).
const fmtAcct = (v) => (Math.round(v) < 0 ? "(" + Math.abs(Math.round(v)).toLocaleString("en-US") + ")" : Math.round(v).toLocaleString("en-US"));
function fmtShort(v) {
  const a = Math.abs(v), s = v < 0 ? "-$" : "$";
  if (a >= 1e6) return s + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2).replace(/\.?0+$/, "") + "M";
  if (a >= 1e3) return s + Math.round(a / 1e3) + "K";
  return s + Math.round(a);
}
const parseDate = (s) => new Date(s + "T00:00:00Z");
const iso = (d) => d.toISOString().slice(0, 10);
const fmtDate = (d, opts = { month: "short", day: "numeric" }) => d.toLocaleDateString("en-US", { timeZone: "UTC", ...opts });

// ---------- CSV ----------
function parseCSV(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift().map((h) => h.trim().toLowerCase());
  const col = (name) => head.indexOf(name);
  const need = ["date", "account", "description", "balance"];
  for (const n of need) if (col(n) < 0) throw new Error(`The CSV needs a "${n}" column.`);
  const num = (s) => (s ? parseFloat(String(s).replace(/[$,]/g, "")) : 0);
  return rows.map((r) => {
    let amount;
    if (col("amount") >= 0) amount = num(r[col("amount")]);
    else amount = num(r[col("credit")]) - num(r[col("debit")]);
    const desc = r[col("description")];
    let category = (RULES.find(([re]) => re.test(desc)) || [])[1];
    if (!category) category = amount >= 0 ? "Other inflows" : "Other outflows";
    return { date: parseDate(r[col("date")].trim()), account: r[col("account")].trim(), desc, amount, balance: num(r[col("balance")]), category };
  }).sort((a, b) => a.date - b.date);
}

// ---------- Model ----------
function buildModel(tx) {
  const accounts = [...new Set(tx.map((t) => t.account))].sort();
  const byDate = new Map();
  for (const t of tx) {
    const k = iso(t.date);
    if (!byDate.has(k)) byDate.set(k, []);
    byDate.get(k).push(t);
  }
  // Opening balance per account = balance before its first transaction, so accounts
  // that are quiet early in the file still count from day one.
  const last = {};
  for (const a of accounts) {
    const first = tx.find((t) => t.account === a);
    last[a] = first.balance - first.amount;
  }
  const days = [];
  for (const [k, list] of byDate) {
    for (const t of list) last[t.account] = t.balance;
    const per = {};
    for (const a of accounts) per[a] = last[a] ?? null;
    const total = accounts.reduce((s, a) => s + (per[a] ?? 0), 0);
    days.push({ date: parseDate(k), per, total });
  }
  const external = tx.filter((t) => t.category !== "Internal transfer");
  return { tx, external, accounts, days, lastDate: days[days.length - 1].date, forecast: buildForecast(external, days) };
}

function sumWhere(list, from, to, pred = () => true) {
  return list.filter((t) => t.date > from && t.date <= to && pred(t)).reduce((s, t) => s + t.amount, 0);
}

function median(a) {
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// 13-week direct-method forecast.
//  - Run-rate lines (receipts, card settlements, vendor payments): trailing 8-week weekly average.
//  - Recurring lines (payroll, rent, debt service, taxes, fees, interest): each description's
//    typical gap between payments is detected from history and projected forward at its latest amount.
//  - The band is the 80% range from the week-to-week variability of the run-rate lines.
function buildForecast(external, days) {
  const end = days[days.length - 1].date;
  const lookback = 8;
  const weekly = {};
  const weeklyNet = [];
  for (let w = 0; w < lookback; w++) {
    const to = new Date(end - w * 7 * DAY), from = new Date(to - 7 * DAY);
    let net = 0;
    for (const t of external) {
      if (t.date > from && t.date <= to && RUN_RATE.has(t.category)) {
        weekly[t.category] = (weekly[t.category] || 0) + t.amount / lookback;
        net += t.amount;
      }
    }
    weeklyNet.push(net);
  }
  const meanNet = weeklyNet.reduce((s, v) => s + v, 0) / lookback;
  const sd = Math.sqrt(weeklyNet.reduce((s, v) => s + (v - meanNet) ** 2, 0) / (lookback - 1));

  // Recurring items: group by description, find the usual gap, project forward.
  const groups = new Map();
  for (const t of external) {
    if (RUN_RATE.has(t.category)) continue;
    const key = t.category + "|" + t.desc;
    if (!groups.has(key)) groups.set(key, new Map());
    const g = groups.get(key), k = iso(t.date);
    g.set(k, (g.get(k) || 0) + t.amount);
  }
  const horizonEnd = new Date(+end + 13 * 7 * DAY);
  const scheduled = [];
  for (const [key, g] of groups) {
    const dates = [...g.keys()].sort();
    if (dates.length < 2) continue;
    const gaps = dates.slice(1).map((d, i) => (parseDate(d) - parseDate(dates[i])) / DAY);
    const gap = Math.round(median(gaps));
    const amount = g.get(dates[dates.length - 1]);
    let next = new Date(+parseDate(dates[dates.length - 1]) + gap * DAY);
    while (next <= horizonEnd) {
      if (next > end) scheduled.push({ date: next, category: key.split("|")[0], amount });
      next = new Date(+next + gap * DAY);
    }
  }

  const lines = ["Receipts", "Payroll", "Vendor payments", "Rent and facilities", "Debt service", "Taxes", "Other"];
  const lineOf = (cat) =>
    ["Customer receipts", "Card settlements", "Other inflows", "Interest income"].includes(cat) ? "Receipts"
      : lines.includes(cat) ? cat : "Other";
  let opening = days[days.length - 1].total;
  const weeks = [];
  for (let k = 1; k <= 13; k++) {
    const from = new Date(+end + (k - 1) * 7 * DAY), to = new Date(+end + k * 7 * DAY);
    const row = { start: new Date(+from + DAY), end: to, opening };
    for (const l of lines) row[l] = 0;
    for (const [cat, v] of Object.entries(weekly)) row[lineOf(cat)] += v;
    for (const s of scheduled) if (s.date > from && s.date <= to) row[lineOf(s.category)] += s.amount;
    row.net = lines.reduce((s, l) => s + row[l], 0);
    row.closing = opening + row.net;
    row.low = row.closing - 1.28 * sd * Math.sqrt(k);
    row.high = row.closing + 1.28 * sd * Math.sqrt(k);
    weeks.push(row);
    opening = row.closing;
  }
  return { weeks, lines, lookback };
}

// ---------- Rendering helpers ----------
const $ = (id) => document.getElementById(id);
const NS = "http://www.w3.org/2000/svg";
function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function niceTicks(min, max, count = 5) {
  const span = max - min || 1;
  const step0 = span / count, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || mag * 10;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(6));
  return ticks;
}
const tip = $("tooltip");
function showTip(html, x, y) {
  tip.innerHTML = html;
  tip.style.opacity = 1;
  const r = tip.getBoundingClientRect();
  let left = x + 14, top = y - r.height - 10;
  if (left + r.width > innerWidth - 8) left = x - r.width - 14;
  if (top < 8) top = y + 14;
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}
const hideTip = () => (tip.style.opacity = 0);
const css = (name) => getComputedStyle(document.querySelector(".viz-root")).getPropertyValue(name).trim();

// ---------- Views ----------
let model, state = { range: "all", account: "All accounts" };

function renderTiles() {
  const { days, external, forecast, lastDate } = model;
  const today = days[days.length - 1], prev = days[days.length - 2];
  const d30 = new Date(lastDate - 30 * DAY), d60 = new Date(lastDate - 60 * DAY);
  const net30 = sumWhere(external, d30, lastDate), netPrior = sumWhere(external, d60, d30);
  const out90 = -sumWhere(external, new Date(lastDate - 90 * DAY), lastDate, (t) => t.amount < 0);
  const daysOnHand = today.total / (out90 / 90);
  const low = forecast.weeks.reduce((m, w) => (w.closing < m.closing ? w : m));
  const rec = (a, b) => sumWhere(external, a, b, (t) => t.amount > 0);
  const rec8 = rec(new Date(lastDate - 56 * DAY), lastDate) / 8, recPrior = rec(new Date(lastDate - 112 * DAY), new Date(lastDate - 56 * DAY)) / 8;
  const delta = (v, label, upGood = true) => {
    const cls = v === 0 ? "" : (v > 0) === upGood ? "up" : "down";
    return `<div class="delta ${cls}">${v >= 0 ? "▲" : "▼"} ${fmtShort(Math.abs(v)).replace("-", "")} ${label}</div>`;
  };
  const tiles = [
    ["Total cash", fmtShort(today.total), delta(today.total - prev.total, "vs prior day")],
    ["Net cash flow, last 30 days", fmtShort(net30), delta(net30 - netPrior, "vs prior 30 days")],
    ["Days of cash on hand", Math.round(daysOnHand).toString(), `<div class="delta">at the 90-day average outflow</div>`],
    ["Lowest forecast balance", fmtShort(low.closing), `<div class="delta">week ending ${fmtDate(low.end)}</div>`],
    ["Average weekly receipts", fmtShort(rec8), delta(rec8 - recPrior, "vs prior 8 weeks")],
  ];
  $("tiles").innerHTML = tiles.map(([l, v, d]) => `<div class="tile"><div class="label">${l}</div><div class="value">${v}</div>${d}</div>`).join("");
}

function renderBalance() {
  const box = $("balance-chart");
  box.innerHTML = "";
  const W = Math.max(box.clientWidth, 320), H = 300, m = { t: 14, r: 64, b: 26, l: 56 };
  const all = state.account === "All accounts";
  let days = model.days;
  if (state.range !== "all") days = days.filter((d) => d.date > new Date(model.lastDate - +state.range * DAY));
  const pts = days.map((d) => ({ date: d.date, v: all ? d.total : d.per[state.account] })).filter((p) => p.v !== null);
  const fc = all ? [{ date: model.lastDate, v: pts[pts.length - 1].v, low: pts[pts.length - 1].v, high: pts[pts.length - 1].v },
    ...model.forecast.weeks.map((w) => ({ date: w.end, v: w.closing, low: w.low, high: w.high }))] : [];

  $("balance-legend").innerHTML = all
    ? `<span class="key"><i class="lk"></i>Actual</span><span class="key"><i class="lk dash"></i>Forecast</span><span class="key"><i class="band"></i>Likely range (80%)</span>`
    : "";

  const x0 = pts[0].date, x1 = fc.length ? fc[fc.length - 1].date : pts[pts.length - 1].date;
  const vals = pts.map((p) => p.v).concat(fc.flatMap((f) => [f.low, f.high]));
  const ticks = niceTicks(Math.min(0, ...vals), Math.max(...vals));
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const X = (d) => m.l + ((d - x0) / (x1 - x0)) * (W - m.l - m.r);
  const Y = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);

  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Line chart of total cash balance with forecast" }, box);
  for (const t of ticks) {
    el("line", { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: t === 0 ? css("--axis") : css("--grid"), "stroke-width": 1 }, svg);
    el("text", { x: m.l - 8, y: Y(t) + 4, "text-anchor": "end" }, svg).textContent = fmtShort(t);
  }
  // month ticks
  const mt = new Date(Date.UTC(x0.getUTCFullYear(), x0.getUTCMonth() + 1, 1));
  const monthsSpan = (x1 - x0) / (30 * DAY);
  const every = monthsSpan > 8 ? 2 : 1;
  for (let d = mt, i = 0; d <= x1; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)), i++) {
    if (i % every) continue;
    el("text", { x: X(d), y: H - 6, "text-anchor": "middle" }, svg).textContent = fmtDate(d, { month: "short" });
  }

  const line = (arr) => arr.map((p, i) => `${i ? "L" : "M"}${X(p.date).toFixed(1)},${Y(p.v).toFixed(1)}`).join("");
  if (fc.length) {
    const band = fc.map((p, i) => `${i ? "L" : "M"}${X(p.date).toFixed(1)},${Y(p.high).toFixed(1)}`).join("") +
      fc.slice().reverse().map((p) => `L${X(p.date).toFixed(1)},${Y(p.low).toFixed(1)}`).join("") + "Z";
    el("path", { d: band, fill: css("--series-1"), opacity: 0.12 }, svg);
    el("path", { d: line(fc), fill: "none", stroke: css("--series-1"), "stroke-width": 2, "stroke-dasharray": "5 4", "stroke-linecap": "round" }, svg);
    el("line", { x1: X(model.lastDate), x2: X(model.lastDate), y1: m.t, y2: H - m.b, stroke: css("--axis"), "stroke-width": 1 }, svg);
    el("text", { x: X(model.lastDate) + 6, y: m.t + 10 }, svg).textContent = "Forecast →";
  }
  el("path", { d: line(pts), fill: "none", stroke: css("--series-1"), "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }, svg);

  // end labels: last actual, last forecast
  const lastP = pts[pts.length - 1];
  el("circle", { cx: X(lastP.date), cy: Y(lastP.v), r: 4.5, fill: css("--series-1"), stroke: css("--surface-1"), "stroke-width": 2 }, svg);
  if (fc.length) {
    const lf = fc[fc.length - 1];
    el("text", { x: X(lf.date) + 8, y: Y(lf.v) + 4, class: "label-strong" }, svg).textContent = fmtShort(lf.v);
  } else {
    el("text", { x: X(lastP.date) + 8, y: Y(lastP.v) + 4, class: "label-strong" }, svg).textContent = fmtShort(lastP.v);
  }

  // crosshair + tooltip
  const hair = el("line", { y1: m.t, y2: H - m.b, stroke: css("--text-secondary"), "stroke-width": 1, opacity: 0 }, svg);
  const dot = el("circle", { r: 4.5, fill: css("--series-1"), stroke: css("--surface-1"), "stroke-width": 2, opacity: 0 }, svg);
  const series = pts.map((p) => ({ ...p, kind: "actual" })).concat(fc.slice(1).map((p) => ({ ...p, kind: "forecast" })));
  const hit = el("rect", { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: "transparent" }, svg);
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const p = series.reduce((b, s) => (Math.abs(X(s.date) - px) < Math.abs(X(b.date) - px) ? s : b));
    hair.setAttribute("x1", X(p.date)); hair.setAttribute("x2", X(p.date)); hair.setAttribute("opacity", 0.5);
    dot.setAttribute("cx", X(p.date)); dot.setAttribute("cy", Y(p.v)); dot.setAttribute("opacity", 1);
    const head = p.kind === "forecast" ? `Week ending ${fmtDate(p.date, { month: "short", day: "numeric", year: "numeric" })} (forecast)` : fmtDate(p.date, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    const rows = p.kind === "forecast"
      ? `<div class="r"><span><i style="border-color:${css("--series-1")};border-top-style:dashed"></i>Forecast</span><b>${fmtFull(p.v)}</b></div><div class="r"><span>Likely range</span><span>${fmtShort(p.low)} to ${fmtShort(p.high)}</span></div>`
      : `<div class="r"><span><i style="border-color:${css("--series-1")}"></i>${all ? "Total cash" : state.account}</span><b>${fmtFull(p.v)}</b></div>`;
    showTip(`<div class="t">${head}</div>${rows}`, ev.clientX, ev.clientY);
  };
  hit.addEventListener("pointermove", move);
  hit.addEventListener("pointerleave", () => { hideTip(); hair.setAttribute("opacity", 0); dot.setAttribute("opacity", 0); });

  // table view
  const cols = all ? ["Total", ...model.accounts] : [state.account];
  const rowsHtml = days.slice().reverse().map((d) => `<tr><td>${fmtDate(d.date, { year: "numeric", month: "short", day: "numeric" })}</td>${cols.map((c) => `<td>${fmtFull(c === "Total" ? d.total : d.per[c] ?? 0)}</td>`).join("")}</tr>`).join("");
  $("balance-table").innerHTML = `<table><thead><tr><th>Date</th>${cols.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rowsHtml}</tbody></table>`;
}

function roundedBar(x, y, w, h, up) {
  // 4px rounded data-end, square at the baseline
  const r = Math.min(4, Math.abs(h), w / 2);
  if (Math.abs(h) < 0.5) return "";
  if (up) return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
}

function renderFlows() {
  const box = $("flow-chart");
  box.innerHTML = "";
  const W = Math.max(box.clientWidth, 300), H = 250, m = { t: 10, r: 8, b: 26, l: 56 };
  const end = model.lastDate, weeks = [];
  for (let k = 12; k >= 0; k--) {
    const to = new Date(end - k * 7 * DAY), from = new Date(to - 7 * DAY);
    weeks.push({ to, inflow: sumWhere(model.external, from, to, (t) => t.amount > 0), outflow: -sumWhere(model.external, from, to, (t) => t.amount < 0) });
  }
  const ticks = niceTicks(-Math.max(...weeks.map((w) => w.outflow)), Math.max(...weeks.map((w) => w.inflow)), 6);
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const Y = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
  const band = (W - m.l - m.r) / weeks.length, bw = Math.min(24, band - 8);
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Weekly inflows and outflows, last 13 weeks" }, box);
  for (const t of ticks) {
    el("line", { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: t === 0 ? css("--axis") : css("--grid"), "stroke-width": 1 }, svg);
    el("text", { x: m.l - 8, y: Y(t) + 4, "text-anchor": "end" }, svg).textContent = fmtShort(Math.abs(t)).replace("$0", "0");
  }
  weeks.forEach((w, i) => {
    const x = m.l + i * band + (band - bw) / 2;
    const g = el("g", {}, svg);
    el("path", { d: roundedBar(x, Y(w.inflow), bw, Y(0) - Y(w.inflow) - 1, true), fill: css("--series-1") }, g);
    el("path", { d: roundedBar(x, Y(0) + 1, bw, Y(-w.outflow) - Y(0) - 1, false), fill: css("--series-2") }, g);
    if (i % 2 === 0) el("text", { x: x + bw / 2, y: H - 6, "text-anchor": "middle" }, svg).textContent = fmtDate(w.to);
    const hit = el("rect", { x: m.l + i * band, y: m.t, width: band, height: H - m.t - m.b, fill: "transparent" }, g);
    hit.addEventListener("pointermove", (ev) => showTip(
      `<div class="t">Week ending ${fmtDate(w.to, { month: "short", day: "numeric", year: "numeric" })}</div>
       <div class="r"><span><i class="box" style="background:${css("--series-1")}"></i>Inflows</span><b>${fmtFull(w.inflow)}</b></div>
       <div class="r"><span><i class="box" style="background:${css("--series-2")}"></i>Outflows</span><b>${fmtFull(w.outflow)}</b></div>
       <div class="r"><span>Net</span><b>${fmtFull(w.inflow - w.outflow)}</b></div>`, ev.clientX, ev.clientY));
    hit.addEventListener("pointerleave", hideTip);
  });
}

function renderCategories() {
  const box = $("category-chart");
  box.innerHTML = "";
  const from = new Date(model.lastDate - 30 * DAY);
  const totals = {};
  for (const t of model.external) if (t.date > from && t.amount < 0) totals[t.category] = (totals[t.category] || 0) - t.amount;
  const rows = Object.entries(totals).sort((a, b) => b[1] - a[1]);
  const sum = rows.reduce((s, r) => s + r[1], 0);
  const W = Math.max(box.clientWidth, 300), rowH = 32, labelW = 140, valW = 64, H = rows.length * rowH + 6;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Outflows by category, last 30 days" }, box);
  const max = rows[0][1], X = (v) => (v / max) * (W - labelW - valW - 8);
  rows.forEach(([cat, v], i) => {
    const y = i * rowH + 6, bh = 18;
    el("text", { x: 0, y: y + 13, class: "label-strong" }, svg).textContent = cat;
    const w = X(v);
    const r = Math.min(4, w / 2);
    el("path", { d: `M${labelW},${y}H${labelW + w - r}Q${labelW + w},${y} ${labelW + w},${y + r}V${y + bh - r}Q${labelW + w},${y + bh} ${labelW + w - r},${y + bh}H${labelW}Z`, fill: css("--series-2") }, svg);
    el("text", { x: labelW + w + 6, y: y + 13 }, svg).textContent = fmtShort(v);
    const hit = el("rect", { x: 0, y: y - 6, width: W, height: rowH, fill: "transparent" }, svg);
    hit.addEventListener("pointermove", (ev) => showTip(`<div class="t">${cat}</div><div class="r"><span>Last 30 days</span><b>${fmtFull(v)}</b></div><div class="r"><span>Share of outflows</span><b>${Math.round((v / sum) * 100)}%</b></div>`, ev.clientX, ev.clientY));
    hit.addEventListener("pointerleave", hideTip);
  });
}

function renderForecastTable() {
  const { weeks, lines, lookback } = model.forecast;
  $("forecast-note").textContent =
    `Direct method.  Receipts and vendor payments use the trailing ${lookback}-week average; payroll, rent, debt service, taxes and fees are projected from their own payment history.  Starts from the ${fmtDate(model.lastDate, { month: "short", day: "numeric", year: "numeric" })} closing balance.`;
  const cell = (v) => `<td>${Math.round(v) === 0 ? "–" : fmtAcct(v)}</td>`;
  const head = `<tr><th>Week ending</th><th>Opening</th>${lines.map((l) => `<th>${l}</th>`).join("")}<th>Net</th><th>Closing</th></tr>`;
  const body = weeks.map((w) => `<tr><td>${fmtDate(w.end, { month: "short", day: "numeric", year: "numeric" })}</td><td>${fmtAcct(w.opening)}</td>${lines.map((l) => cell(w[l])).join("")}${cell(w.net)}<td class="${w.closing < 0 ? "neg" : ""}"><b>${fmtAcct(w.closing)}</b></td></tr>`).join("");
  const tot = (l) => weeks.reduce((s, w) => s + w[l], 0);
  const foot = `<tr class="total"><td>13 weeks</td><td>${fmtAcct(weeks[0].opening)}</td>${lines.map((l) => cell(tot(l))).join("")}${cell(tot("net"))}<td>${fmtAcct(weeks[12].closing)}</td></tr>`;
  $("forecast-table").innerHTML = `<table><thead>${head}</thead><tbody>${body}${foot}</tbody></table>`;
}

function renderAccounts() {
  const { days, accounts } = model;
  const today = days[days.length - 1];
  const ago = days.filter((d) => d.date <= new Date(model.lastDate - 30 * DAY)).pop() || days[0];
  const rows = accounts.map((a) => {
    const v = today.per[a] ?? 0, c = v - (ago.per[a] ?? 0);
    return `<tr><td>${a}</td><td>${fmtAcct(v)}</td><td>${fmtAcct(c)}</td><td>${Math.round((v / today.total) * 100)}%</td></tr>`;
  }).join("");
  $("accounts-table").innerHTML = `<table><thead><tr><th>Account</th><th>Balance</th><th>Change, 30 days</th><th>Share</th></tr></thead><tbody>${rows}
    <tr class="total"><td>Total</td><td>${fmtAcct(today.total)}</td><td>${fmtAcct(today.total - ago.total)}</td><td>100%</td></tr></tbody></table>`;
}

function renderAll() {
  $("asof").textContent = `As of ${fmtDate(model.lastDate, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}  ·  ${model.tx.length.toLocaleString()} transactions across ${model.accounts.length} accounts`;
  const sel = $("account");
  sel.innerHTML = ["All accounts", ...model.accounts].map((a) => `<option${a === state.account ? " selected" : ""}>${a}</option>`).join("");
  renderTiles();
  renderBalance();
  renderFlows();
  renderCategories();
  renderForecastTable();
  renderAccounts();
}

function load(text) {
  try {
    model = buildModel(parseCSV(text));
    state.account = "All accounts";
    renderAll();
  } catch (e) {
    $("asof").textContent = "Couldn't read that file: " + e.message;
  }
}

// ---------- Wiring ----------
$("range").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  state.range = b.dataset.range;
  for (const x of $("range").children) x.classList.toggle("on", x === b);
  renderBalance();
});
$("account").addEventListener("change", (e) => { state.account = e.target.value; renderBalance(); });
$("file").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (f) load(await f.text());
});
let rt;
addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => model && renderAll(), 120); });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => model && renderAll());

if (window.DEMO_CSV) load(window.DEMO_CSV);
else fetch("data/bank_transactions.csv")
  .then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); })
  .then(load)
  .catch(() => { $("asof").textContent = "Open this page through a local web server (see README), or use “Load a bank CSV”."; });
