/* VeriOdds Agent demo UI — static, no framework.
 *
 * Data sources (tried in order):
 *   1. ../agent/flags.json + ../agent/markets-snapshot.json  (Slice C agent output)
 *   2. sample-flags.json + sample-markets-snapshot.json      (bundled, clearly labelled)
 * If neither exists, the page shows the "no data yet" banner with the
 * command to generate the files — never a blank page.
 */
"use strict";

const REAL_FLAGS = "../agent/flags.json";
const REAL_SNAPSHOT = "../agent/markets-snapshot.json";
const SAMPLE_FLAGS = "sample-flags.json";
const SAMPLE_SNAPSHOT = "sample-markets-snapshot.json";
const STALE_AFTER_MS = 24 * 60 * 60 * 1000; // 24h

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmtUsd(n) {
  if (n == null || Number.isNaN(Number(n))) return "—";
  return "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
}
function fmtPct(n) {
  if (n == null || Number.isNaN(Number(n))) return "—";
  return (Number(n) * 100).toFixed(0) + "%";
}
function fmtChange(n) {
  if (n == null || Number.isNaN(Number(n))) return "";
  const v = Number(n);
  const cls = v >= 0 ? "up" : "down";
  return `<span class="change ${cls}">${v >= 0 ? "+" : ""}${v.toFixed(2)}%</span>`;
}
function shortPk(pk) {
  const s = String(pk ?? "");
  return s.length > 12 ? s.slice(0, 6) + "…" + s.slice(-4) : s;
}
function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString("en-GB", {
    year: "numeric", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  });
}
function modeBadge(mode) {
  return mode === "live"
    ? `<span class="badge live">Live</span>`
    : `<span class="badge retro">Retrospective</span>`;
}
function statusBadge(status) {
  const label = { open: "Open", ended: "Ended", resolvedYes: "Resolved YES", resolvedNo: "Resolved NO" }[status] || status;
  return `<span class="status ${esc(status)}">${esc(label)}</span>`;
}
function directionLabel(d) {
  return { YES_UNDERPRICED: "YES underpriced", NO_UNDERPRICED: "NO underpriced", FAIR: "Fair" }[d] || d || "—";
}

async function tryFetch(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function loadData() {
  // Prefer the real agent output; fall back to the bundled sample files.
  try {
    const [flagsDoc, snapDoc] = await Promise.all([tryFetch(REAL_FLAGS), tryFetch(REAL_SNAPSHOT)]);
    return { flagsDoc, snapDoc, sample: false };
  } catch (eReal) {
    try {
      const [flagsDoc, snapDoc] = await Promise.all([tryFetch(SAMPLE_FLAGS), tryFetch(SAMPLE_SNAPSHOT)]);
      return { flagsDoc, snapDoc, sample: true };
    } catch (eSample) {
      throw new Error(`Real agent files missing (${eReal.message}) and sample files missing (${eSample.message}).`);
    }
  }
}

function renderPrices(prices) {
  const order = [["solana", "SOL"], ["bitcoin", "BTC"], ["ethereum", "ETH"]];
  $("prices").innerHTML = order.map(([key, label]) => {
    const p = prices && prices[key];
    if (!p) return `<div class="price-card"><div class="asset">${label}</div><div class="value">—</div></div>`;
    return `<div class="price-card"><div class="asset">${label} / USD</div>` +
      `<div class="value">${fmtUsd(p.usd)}${fmtChange(p.usd_24h_change)}</div>` +
      `<div class="asset">24h change</div></div>`;
  }).join("");
}

function renderFlags(flags) {
  const box = $("flags");
  $("flagCount").textContent = flags.length ? `(${flags.length})` : "";
  $("flagsEmpty").hidden = flags.length > 0;
  box.innerHTML = flags.map((f) => `
    <article class="flag-card ${f.mode === "live" ? "live" : ""}">
      <div class="flag-head">
        <span class="asset">${esc(f.asset)}</span>
        <span class="threshold">above ${fmtUsd(f.thresholdUsd)}</span>
        ${modeBadge(f.mode)}
        <span class="badge dir">${esc(directionLabel(f.direction))}</span>
      </div>
      <div class="bars">
        <div class="bar-row"><span class="label">Implied YES</span>
          <span class="bar-track"><span class="bar-fill" style="width:${(f.impliedYes ?? 0) * 100}%"></span></span>
          <span class="pct">${fmtPct(f.impliedYes)}</span></div>
        <div class="bar-row"><span class="label">Fair YES</span>
          <span class="bar-track"><span class="bar-fill fair" style="width:${(f.fairYes ?? 0) * 100}%"></span></span>
          <span class="pct">${fmtPct(f.fairYes)}</span></div>
      </div>
      <p>Divergence: <span class="divergence">${fmtPct(f.divergence)}</span></p>
      <p class="explanation">${esc(f.explanation || "No explanation provided.")}</p>
      <p class="flag-meta">Market <span class="pubkey" title="${esc(f.market)}">${esc(shortPk(f.market))}</span> ·
        Status: ${esc(f.status ?? "—")} · Ends: ${esc(fmtTime(f.endsAt))}</p>
    </article>`).join("");
}

function renderMarkets(snapshot, flaggedPks) {
  const rows = (snapshot.markets || snapshot || []).slice();
  rows.sort((a, b) => {
    const fa = flaggedPks.has(a.market) ? 0 : 1, fb = flaggedPks.has(b.market) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return (b.divergence ?? 0) - (a.divergence ?? 0);
  });
  $("marketCount").textContent = rows.length ? `(${rows.length} scored)` : "";
  $("marketsBody").innerHTML = rows.map((m) => {
    const flagged = flaggedPks.has(m.market);
    return `<tr class="${flagged ? "flagged-row" : ""}">
      <td><span class="pubkey" title="${esc(m.market)}">${esc(shortPk(m.market))}</span></td>
      <td>${esc(m.asset)}</td>
      <td class="num">${fmtUsd(m.thresholdUsd)}</td>
      <td>${statusBadge(m.status)}</td>
      <td class="num">${fmtPct(m.impliedYes)}</td>
      <td class="num">${fmtPct(m.fairYes)}</td>
      <td class="num">${fmtPct(m.divergence)}</td>
      <td>${flagged ? '<span class="flag-mark">✓ Flagged</span>' : "—"}</td>
    </tr>`;
  }).join("");
}

async function main() {
  try {
    const { flagsDoc, snapDoc, sample } = await loadData();
    const flags = flagsDoc.flags || [];
    const flaggedPks = new Set(flags.map((f) => f.market));
    const summary = flagsDoc.summary || snapDoc.summary || {};
    const generatedAt = flagsDoc.generatedAt || snapDoc.generatedAt;

    $("sampleBanner").hidden = !sample;
    $("noData").hidden = true;

    renderPrices(flagsDoc.prices || snapDoc.prices);
    $("generatedAt").textContent = generatedAt
      ? "Data generated: " + fmtTime(generatedAt) : "Generated time unknown";
    $("summary").textContent =
      `Markets scored: ${summary.total ?? "—"} · Flagged: ${summary.flagged ?? flags.length} · ` +
      `Live: ${summary.live ?? "—"} · Retrospective: ${summary.retrospective ?? "—"}`;

    if (generatedAt) {
      const ageMs = Date.now() - new Date(generatedAt).getTime();
      if (!Number.isNaN(ageMs) && ageMs > STALE_AFTER_MS) {
        const el = $("freshness");
        el.textContent = `Data is ${Math.round(ageMs / 3600000)}h old — re-run the agent for fresh scores.`;
        el.classList.add("stale");
      }
    }

    renderFlags(flags);
    renderMarkets(snapDoc, flaggedPks);
  } catch (err) {
    // Nothing usable on disk: show the explicit no-data message, never a blank page.
    $("noData").hidden = false;
    $("loadError").hidden = false;
    $("loadError").textContent = "Load failed: " + err.message;
    $("generatedAt").textContent = "No data loaded.";
    renderFlags([]);
    renderMarkets({ markets: [] }, new Set());
  }
}

main();
