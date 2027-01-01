#!/usr/bin/env node
// sync-catalog.js — rebuilds the BOARD_GAMES list in board-games-data.js from
// the two Google Sheets the business maintains:
//   INVENTORY_CSV_URL — the inventory sheet's "BGI" tab (names, category,
//                       players, description, owner, ...), as a CSV export link
//   PRICING_CSV_URL   — the Prices sheet's "Board Game Pricing" tab (1/2/3-day
//                       rates, out of print, TGTG duration), as a CSV export link
// Both links come from environment variables (GitHub Actions secrets), so the
// spreadsheet addresses never appear in this public repository.
//
// Only the BOARD_GAMES array is replaced; the rest of the file (header,
// CATEGORY_COLORS) is kept as is. The pricing tab's "12 hours - for late fee"
// column is internal and is never read.
//
// Usage: node tools/sync-catalog.js [path/to/board-games-data.js]
// Exits non-zero, without writing anything, if a sheet looks wrong.
"use strict";
const fs = require("fs");
const path = require("path");

const FILE = path.resolve(process.argv[2] || "board-games-data.js");

// Sheet spelling -> the name shown on the site. Bundles, the quiz and saved
// client picks look games up by these names, so tidied spellings stay put
// even though the sheet still has the original ones.
const DISPLAY_NAMES = {
  "5 minute Dungeon + Expansion": "5 Minute Dungeon + Expansion",
  "Brick Like this": "Brick Like This",
  "Spot it- Friends": "Spot it - Friends",
  "Unmatched Stars and Stripes": "Unmatched: Stars and Stripes",
  "Unmatched SLINGS AND ARROW": "Unmatched SLINGS AND ARROWS",
};

// Columns the sync cannot work without. Matched by header name, never by
// position, because columns get inserted and reordered in the sheets.
const INVENTORY_COLUMNS = ["owner", "board game", "game type", "primary mechanic", "tgtg player type",
  "tgtg category", "number of players", "duration of play (experience)", "brief description"];
const PRICING_COLUMNS = ["board game", "out of print", "tgtg duration", "1 day", "2 days", "3 days"];

class SyncError extends Error {}
function fail(msg) { throw new SyncError(msg); }

function parseCSV(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  return rows;
}

// Rows as objects keyed by lower-cased header. A required column matches a
// header that starts with it ("tgtg duration" matches "TGTG Duration (Light, Med, Heavy)").
function toTable(csv, required, label) {
  const [head, ...rows] = parseCSV(csv);
  if (!head) fail(`the ${label} sheet came back empty`);
  const headers = head.map((h) => h.trim().toLowerCase());
  const keyFor = {};
  for (const col of required) {
    const i = headers.findIndex((h) => h === col || h.startsWith(col));
    if (i < 0) fail(`the ${label} sheet has no "${col}" column (headers: ${head.join(" | ")})`);
    keyFor[col] = i;
  }
  return rows
    .map((r) => { const o = {}; for (const col of required) o[col] = (r[keyFor[col]] || "").trim(); return o; })
    .filter((o) => o["board game"]);
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

function price(v, game, col) {
  const s = String(v || "").replace(/[₱,\s]/g, "");
  if (!s) return 0; // blank = not priced yet, shown as "Ask us for a quote"
  if (!/^\d+(\.\d+)?$/.test(s)) fail(`"${game}" has a ${col} price that isn't a number: "${v}"`);
  return Number(s);
}

async function fetchCSV(envName) {
  const url = process.env[envName];
  if (!url) fail(`${envName} is not set`);
  let res;
  try { res = await fetch(url, { redirect: "follow" }); } catch (e) { fail(`could not download ${envName}: ${e.message}`); }
  if (!res.ok) fail(`downloading ${envName} returned HTTP ${res.status}`);
  const text = await res.text();
  if (/^\s*<(!doctype|html)/i.test(text)) fail(`${envName} returned a web page instead of CSV (is the sheet still shared "anyone with the link"?)`);
  return text;
}

function readCurrent() {
  const src = fs.readFileSync(FILE, "utf8");
  const start = src.indexOf("const BOARD_GAMES = [");
  const end = src.indexOf("\n  ];", start);
  if (start < 0 || end < 0) fail(`could not find the BOARD_GAMES list in ${FILE}`);
  const sandbox = {};
  new Function("window", src)(sandbox);
  return { src, start, end, games: sandbox.BoardGamesData.BOARD_GAMES };
}

function entryLine(g) {
  const s = JSON.stringify;
  return `  {name:${s(g.name)}, category:${s(g.category)}, players:${s(g.players)}, description:${s(g.description)}, ` +
    `mode:${s(g.mode)}, gameType:${s(g.gameType)}, durationExperience:${s(g.durationExperience)}, ` +
    `tgtgDuration:${s(g.tgtgDuration)}, playerType:${s(g.playerType)}, primaryMechanic:${s(g.primaryMechanic)}, ` +
    `owner:${s(g.owner)}, d1:${g.d1}, d2:${g.d2}, d3:${g.d3}, outOfPrint:${g.outOfPrint}},`;
}

async function main() {
  const inventory = toTable(await fetchCSV("INVENTORY_CSV_URL"), INVENTORY_COLUMNS, "inventory");
  const pricing = toTable(await fetchCSV("PRICING_CSV_URL"), PRICING_COLUMNS, "pricing");
  const current = readCurrent();

  // A half-loaded or accidentally cleared sheet must not wipe the site.
  const minRows = Math.floor(current.games.length * 0.8);
  if (inventory.length < minRows) fail(`the inventory sheet has ${inventory.length} games, fewer than 80% of the ${current.games.length} on the site`);
  if (pricing.length < minRows) fail(`the pricing sheet has ${pricing.length} games, fewer than 80% of the ${current.games.length} on the site`);

  const priceRow = new Map(pricing.map((r) => [norm(r["board game"]), r]));
  const currentByName = new Map(current.games.map((g) => [norm(g.name), g]));
  const seen = new Set();
  const games = [];
  const unpriced = [];
  for (const r of inventory) {
    const sheetName = r["board game"];
    const name = DISPLAY_NAMES[sheetName] || sheetName;
    if (seen.has(norm(name))) fail(`"${name}" appears twice in the inventory sheet`);
    seen.add(norm(name));
    const p = priceRow.get(norm(sheetName)) || priceRow.get(norm(name));
    if (!p) unpriced.push(name);
    const old = currentByName.get(norm(name)) || {};
    const gameType = r["game type"];
    games.push({
      name,
      category: r["tgtg category"] || old.category || "Uncategorized / New Arrival",
      players: r["number of players"] || old.players || "",
      // A few descriptions were written by hand where the sheet is blank; keep those.
      description: r["brief description"] || old.description || "",
      mode: /^cooperative/i.test(gameType) ? "Cooperative" : "Competitive",
      gameType,
      durationExperience: r["duration of play (experience)"],
      // The pricing sheet's duration wins; the inventory sheet has the same column.
      tgtgDuration: (p && p["tgtg duration"]) || old.tgtgDuration || "",
      playerType: r["tgtg player type"],
      primaryMechanic: r["primary mechanic"],
      owner: r["owner"],
      d1: p ? price(p["1 day"], name, "1 Day") : 0,
      d2: p ? price(p["2 days"], name, "2 Days") : 0,
      d3: p ? price(p["3 days"], name, "3 Days") : 0,
      outOfPrint: /^yes/i.test((p && p["out of print"]) || ""),
    });
  }
  games.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));

  const body = games.map(entryLine).join("\n");
  const next = current.src.slice(0, current.start) + "const BOARD_GAMES = [\n" + body + current.src.slice(current.end);
  if (next === current.src) { console.log(`sync-catalog: ${games.length} games, no changes.`); return; }

  const before = new Set(current.games.map((g) => norm(g.name)));
  const after = new Set(games.map((g) => norm(g.name)));
  const added = games.filter((g) => !before.has(norm(g.name))).map((g) => g.name);
  const removed = current.games.filter((g) => !after.has(norm(g.name))).map((g) => g.name);
  fs.writeFileSync(FILE, next);
  console.log(`sync-catalog: wrote ${games.length} games to ${path.basename(FILE)}.`);
  if (added.length) console.log("  added: " + added.join(", "));
  if (removed.length) console.log("  removed: " + removed.join(", "));
  if (unpriced.length) console.log("  no price row (shown as \"Ask us for a quote\"): " + unpriced.join(", "));
}

main().catch((e) => {
  console.error("sync-catalog: " + (e instanceof SyncError ? e.message : e.stack || String(e)) + " — nothing was changed.");
  process.exitCode = 1;
});
