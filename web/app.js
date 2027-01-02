const encoder = new TextEncoder();
const decoder = new TextDecoder();

const UMBRAL_URL = 'https://umbralmarket.com/forever';
const UMBRAL_API_URL = 'https://umbralmarket.com/api/forever/v1';
const UMBRAL_ITEM_URL = `${UMBRAL_URL}/item/`;
const UMBRAL_TOOLTIP_URL = (id) => `https://umbralmarket.com/api/forever/v1/item/${encodeURIComponent(String(id))}/tooltip`;
const ICON_URL = (icon) => `https://wow.zamimg.com/images/wow/icons/large/${encodeURIComponent(icon)}.jpg`;
const ITEM_CACHE_KEY = 'wpc.itemTooltips.v1';
const SNAPSHOT_CACHE_KEY = 'wpc.snapshot.v1';
const REFRESH_COOLDOWNS_KEY = 'wpc.refreshCooldowns.v1';
const PRICE_TTL_MS = 60 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 60 * 60 * 1000;
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function debounce(fn, ms) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function readInt(input, fallback) {
  const raw = input.value.trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function formatStamp(stamp) {
  if (!stamp) return 'unknown';
  return stamp.replace('T', ' ').replace(/\.\d+Z$/, 'Z').replace(/Z$/, ' UTC');
}

/**
 * Thin wrapper around the Blood-compiled wasm32 module.
 *
 * Exports:
 *   wpc_load(data_ptr, data_len) -> u64 handle (0 = invalid JSON)
 *   wpc_free(handle) -> u32
 *   wpc_list(handle, ruleset, faction, level, from, to, out) -> i32 bytes (negative = -needed)
 *   wpc_plan(handle, ruleset, faction, profession, level, from, to, out) -> i32 bytes
 *   wpc_resolve_set(houses, ruleset, out) -> i32 bytes
 *   wpc_apply_prices(handle, ruleset, faction, items, now, out) -> i32 bytes
 *   wpc_apply_catalog(handle, recipes, items, now, out) -> i32 bytes
 *   wpc_snapshot(handle, out) -> i32 bytes
 *   blood_alloc(len, align) / blood_free(ptr, len)
 */
class Planner {
  constructor(instance) {
    this.ex = instance.exports;
    this.handle = 0n;
    if (typeof this.ex.__wasm_call_ctors === 'function') this.ex.__wasm_call_ctors();
  }

  alloc(bytes) {
    const cap = Math.max(bytes.length, 1);
    const ptr = this.ex.blood_alloc(cap, 16) >>> 0;
    if (ptr === 0) throw new Error('WebAssembly memory allocation failed');
    if (bytes.length > 0) {
      new Uint8Array(this.ex.memory.buffer, ptr, bytes.length).set(bytes);
    }
    return { ptr, len: bytes.length, cap };
  }

  allocStr(text) {
    return this.alloc(encoder.encode(text));
  }

  free(buf) {
    if (buf) this.ex.blood_free(buf.ptr, buf.cap);
  }

  load(dataBytes) {
    const buf = this.alloc(dataBytes);
    try {
      const handle = BigInt.asUintN(64, this.ex.wpc_load(buf.ptr, buf.len));
      if (handle === 0n) throw new Error('the planner could not parse data.json');
      if (this.handle !== 0n) this.ex.wpc_free(this.handle);
      this.handle = handle;
    } finally {
      this.free(buf);
    }
  }

  callText(minCap, invoke) {
    let cap = minCap;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const outPtr = this.ex.blood_alloc(cap, 16) >>> 0;
      if (outPtr === 0) throw new Error('WebAssembly memory allocation failed');
      try {
        const n = invoke(outPtr, cap);
        if (n < 0) {
          cap = -n + 64;
          continue;
        }
        if (n > cap) throw new Error('the planner returned an invalid output length');
        const bytes = new Uint8Array(this.ex.memory.buffer, outPtr, n);
        return decoder.decode(bytes);
      } finally {
        this.ex.blood_free(outPtr, cap);
      }
    }
    throw new Error('the planner response did not fit in the output buffer');
  }

  callJson(minCap, invoke) {
    return JSON.parse(this.callText(minCap, invoke));
  }

  list(ruleset, faction, level, from, to) {
    const rs = this.allocStr(ruleset);
    const fa = this.allocStr(faction);
    try {
      return this.callJson(8192, (outPtr, cap) =>
        this.ex.wpc_list(this.handle, rs.ptr, rs.len, fa.ptr, fa.len, level, from, to, outPtr, cap),
      );
    } finally {
      this.free(rs);
      this.free(fa);
    }
  }

  plan(ruleset, faction, profession, level, from, to) {
    const rs = this.allocStr(ruleset);
    const fa = this.allocStr(faction);
    const pr = this.allocStr(profession);
    try {
      return this.callJson(16384, (outPtr, cap) =>
        this.ex.wpc_plan(
          this.handle,
          rs.ptr, rs.len,
          fa.ptr, fa.len,
          pr.ptr, pr.len,
          level, from, to,
          outPtr, cap,
        ),
      );
    } finally {
      this.free(rs);
      this.free(fa);
      this.free(pr);
    }
  }

  resolveSet(housesJson, ruleset) {
    const ho = this.allocStr(housesJson);
    const rs = this.allocStr(ruleset);
    try {
      return this.callJson(2048, (outPtr, cap) =>
        this.ex.wpc_resolve_set(ho.ptr, ho.len, rs.ptr, rs.len, outPtr, cap),
      );
    } finally {
      this.free(ho);
      this.free(rs);
    }
  }

  applyPrices(ruleset, faction, itemsJson, now) {
    const rs = this.allocStr(ruleset);
    const fa = this.allocStr(faction);
    const it = this.allocStr(itemsJson);
    const nw = this.allocStr(now);
    try {
      return this.callJson(2048, (outPtr, cap) =>
        this.ex.wpc_apply_prices(
          this.handle,
          rs.ptr, rs.len,
          fa.ptr, fa.len,
          it.ptr, it.len,
          nw.ptr, nw.len,
          outPtr, cap,
        ),
      );
    } finally {
      this.free(rs);
      this.free(fa);
      this.free(it);
      this.free(nw);
    }
  }

  applyCatalog(recipesJson, itemsJson, now) {
    const rc = this.allocStr(recipesJson);
    const it = this.allocStr(itemsJson);
    const nw = this.allocStr(now);
    try {
      return this.callJson(2048, (outPtr, cap) =>
        this.ex.wpc_apply_catalog(
          this.handle,
          rc.ptr, rc.len,
          it.ptr, it.len,
          nw.ptr, nw.len,
          outPtr, cap,
        ),
      );
    } finally {
      this.free(rc);
      this.free(it);
      this.free(nw);
    }
  }

  snapshotText() {
    return this.callText(32768, (outPtr, cap) => this.ex.wpc_snapshot(this.handle, outPtr, cap));
  }
}

const state = {
  data: null,
  planner: null,
  region: 'eu',
  ruleset: '',
  faction: '',
  level: 60,
  from: 1,
  to: null,
  selected: '',
  listing: null,
  refreshing: false,
  refreshCooldowns: loadRefreshCooldowns(),
};

function marketRefreshKey(ruleset, faction, region) {
  return `${String(ruleset).toLowerCase()}|${String(faction).toLowerCase()}|${String(region).toLowerCase()}`;
}

function loadRefreshCooldowns() {
  try {
    const raw = localStorage.getItem(REFRESH_COOLDOWNS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const now = Date.now();
    const result = {};
    for (const [key, value] of Object.entries(parsed)) {
      const ms = Number(value);
      if (Number.isFinite(ms) && ms > 0 && now - ms < REFRESH_COOLDOWN_MS) result[key] = ms;
    }
    return result;
  } catch {
    return {};
  }
}

function saveRefreshCooldowns() {
  try {
    localStorage.setItem(REFRESH_COOLDOWNS_KEY, JSON.stringify(state.refreshCooldowns));
  } catch {
    // localStorage may be unavailable; the in-memory cooldown still applies.
  }
}

function refreshCooldownRemaining(key) {
  const at = Number(state.refreshCooldowns[key]) || 0;
  if (!at) return 0;
  const remaining = REFRESH_COOLDOWN_MS - (Date.now() - at);
  return remaining > 0 ? remaining : 0;
}

function formatCooldown(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function markets() {
  return Array.isArray(state.data?.markets) ? state.data.markets : [];
}

function sameMarket(market, ruleset, faction) {
  return String(market.ruleset).toLowerCase() === String(ruleset).toLowerCase()
    && String(market.faction).toLowerCase() === String(faction).toLowerCase();
}

function currentMarket() {
  return markets().find((m) => sameMarket(m, state.ruleset, state.faction));
}

function isStale(stamp, ttlMs) {
  if (!stamp) return true;
  const ms = Date.parse(stamp);
  if (!Number.isFinite(ms)) return true;
  return Date.now() - ms > ttlMs;
}

function catalogIsFresh() {
  if (isStale(state.data?.catalog_updated_at, CATALOG_TTL_MS)) return false;
  const professions = Array.isArray(state.data?.professions) ? state.data.professions : [];
  return professions.some((p) => p.slug);
}

function marketIsFresh() {
  const market = currentMarket();
  return Boolean(market) && !isStale(market.updated_at, PRICE_TTL_MS);
}

const RULESET_OPTIONS = [
  { value: 'rp', label: 'RP (Roleplay)' },
  { value: 'normal', label: 'PvE (normal)' },
  { value: 'pvp', label: 'PvP' },
  { value: 'rppvp', label: 'RP-PvP' },
];

const FACTION_OPTIONS = [
  { value: 'alliance', label: 'Alliance' },
  { value: 'horde', label: 'Horde' },
  { value: 'neutral', label: 'Neutral' },
];

function optionList(baseOptions, extraValues) {
  const options = baseOptions.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.value.toLowerCase()));
  for (const value of extraValues) {
    const text = String(value ?? '').trim();
    const key = text.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    options.push({ value: text, label: text });
  }
  return options;
}

function populateFactions(preferred) {
  const factions = optionList(FACTION_OPTIONS, markets().map((m) => m.faction));
  const select = $('faction');
  clear(select);
  for (const faction of factions) {
    const option = h('option', null, faction.label);
    option.value = faction.value;
    select.appendChild(option);
  }
  const preferredValue = preferred
    ? factions.find((f) => f.value.toLowerCase() === String(preferred).toLowerCase())?.value
    : undefined;
  select.value = preferredValue ?? factions[0].value;
  state.faction = select.value;
}

function populateControls(preferredRuleset, preferredFaction) {
  const rulesets = optionList(RULESET_OPTIONS, markets().map((m) => m.ruleset));
  const select = $('ruleset');
  clear(select);
  for (const ruleset of rulesets) {
    const option = h('option', null, ruleset.label);
    option.value = ruleset.value;
    select.appendChild(option);
  }
  const preferred = preferredRuleset
    ? rulesets.find((r) => r.value.toLowerCase() === String(preferredRuleset).toLowerCase())?.value
    : undefined;
  select.value = preferred ?? rulesets[0].value;
  state.ruleset = select.value;
  populateFactions(preferredFaction ?? state.faction);
}

let refreshCooldownTimer = 0;

function updateRefreshButton() {
  const button = $('refresh-button');
  if (!button) return;
  const key = marketRefreshKey(state.ruleset, state.faction, state.region);
  const remaining = state.refreshing ? 0 : refreshCooldownRemaining(key);
  button.disabled = state.refreshing || remaining > 0;
  button.textContent = state.refreshing ? 'Refreshing…' : 'Refresh from Umbral Market';
  if (state.refreshing) {
    button.title = 'Refreshing from Umbral Market…';
  } else if (remaining > 0) {
    button.title = `Already refreshed from Umbral Market; available again in ${formatCooldown(remaining)}.`;
  } else {
    button.title = 'Refresh prices and recipes from Umbral Market';
  }
  clearTimeout(refreshCooldownTimer);
  if (remaining > 0) {
    refreshCooldownTimer = setTimeout(updateRefreshButton, remaining + 50);
  }
}

function renderMeta() {
  const market = currentMarket();
  const meta = $('market-meta');
  if (market) {
    meta.textContent = `${market.prices.length.toLocaleString()} prices · updated ${formatStamp(market.updated_at)}`;
  } else {
    meta.textContent = 'no AH prices for this market';
  }
  const generated = formatStamp(state.data.generated_at);
  const synced = state.data.catalog_updated_at ? ` · recipes synced ${formatStamp(state.data.catalog_updated_at)}` : '';
  const status = $('status');
  status.textContent = `Snapshot generated ${generated}${synced} · market ${state.region.toUpperCase()}`;
  status.classList.remove('hidden');
}

function setError(message) {
  const box = $('error');
  if (!message) {
    box.textContent = '';
    box.classList.add('hidden');
    return;
  }
  box.textContent = message;
  box.classList.remove('hidden');
}

function makeTable(headers, rows, numericCols) {
  const wrap = h('div', 'table-wrap');
  const table = h('table', 'data-table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headers.forEach((label, idx) => {
    const th = h('th', numericCols[idx] ? 'num' : null, label);
    th.scope = 'col';
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    row.forEach((cell, idx) => {
      const td = h('td', numericCols[idx] ? 'num' : null);
      if (cell instanceof Node) td.appendChild(cell);
      else td.textContent = cell;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

function addStat(grid, label, value) {
  const stat = h('div', 'stat');
  stat.appendChild(h('span', 'k', label));
  stat.appendChild(h('span', 'v', value));
  grid.appendChild(stat);
}

const itemInfoCache = new Map();
let savedItemInfo = loadSavedItemInfo();
const fetchQueue = [];
let activeFetches = 0;
const MAX_FETCHES = 3;
let tooltipEl = null;
let tooltipTimer = 0;
let activeTooltipLink = null;

function pumpFetchQueue() {
  while (activeFetches < MAX_FETCHES && fetchQueue.length > 0) {
    const task = fetchQueue.shift();
    activeFetches += 1;
    fetch(task.url, { headers: { Accept: 'application/json' } })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then(
        (info) => task.resolve(info),
        (error) => task.reject(error),
      )
      .finally(() => {
        activeFetches -= 1;
        pumpFetchQueue();
      });
  }
}

function enqueueFetch(url) {
  return new Promise((resolve, reject) => {
    fetchQueue.push({ url, resolve, reject });
    pumpFetchQueue();
  });
}

function loadSavedItemInfo() {
  try {
    const raw = localStorage.getItem(ITEM_CACHE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return new Map();
    return new Map(Object.entries(parsed));
  } catch {
    return new Map();
  }
}

function cacheItemInfo(id, info) {
  savedItemInfo.set(String(id), info);
  if (savedItemInfo.size > 500) {
    const keys = [...savedItemInfo.keys()];
    for (const key of keys.slice(0, savedItemInfo.size - 400)) savedItemInfo.delete(key);
  }
  try {
    localStorage.setItem(ITEM_CACHE_KEY, JSON.stringify(Object.fromEntries(savedItemInfo)));
  } catch {
    // localStorage may be unavailable; the in-memory cache still works.
  }
}

function getItemInfo(itemId) {
  const key = String(itemId);
  if (savedItemInfo.has(key)) return Promise.resolve(savedItemInfo.get(key));
  if (!itemInfoCache.has(key)) {
    const request = enqueueFetch(UMBRAL_TOOLTIP_URL(itemId))
      .then((info) => {
        cacheItemInfo(key, info);
        return info;
      })
      .catch((error) => {
        itemInfoCache.delete(key);
        throw error;
      });
    itemInfoCache.set(key, request);
  }
  return itemInfoCache.get(key);
}

function formatCurrency(copper) {
  if (copper === null || copper === undefined || Number.isNaN(Number(copper))) return '—';
  const amount = Math.round(Number(copper));
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const gold = Math.floor(abs / 10000);
  const rest = abs % 10000;
  const silver = Math.floor(rest / 100);
  const copperPart = rest % 100;
  if (gold > 0) return `${sign}${gold}g ${silver}s ${copperPart}c`;
  if (silver > 0) return `${sign}${silver}s ${copperPart}c`;
  return `${sign}${copperPart}c`;
}

function vendorSellPrice(info) {
  if (!info || !Array.isArray(info.lines)) return null;
  for (const line of info.lines) {
    if (typeof line.m === 'number' && (line.k === 'money' || /sell price/i.test(line.t || ''))) {
      return line.m;
    }
  }
  return null;
}

function ensureTooltip() {
  if (!tooltipEl) {
    tooltipEl = h('div', 'item-tooltip hidden');
    tooltipEl.setAttribute('role', 'tooltip');
    tooltipEl.addEventListener('mouseenter', () => clearTimeout(tooltipTimer));
    tooltipEl.addEventListener('mouseleave', scheduleHideTooltip);
    document.body.appendChild(tooltipEl);
  }
  return tooltipEl;
}

function colorClass(color) {
  switch (color) {
    case 'y': return 'tt-yellow';
    case 'g': return 'tt-green';
    case 'gr': return 'tt-gray';
    case 'r': return 'tt-red';
    case 'b': return 'tt-blue';
    default: return 'tt-white';
  }
}

function qualityClass(q) {
  const n = Number(q);
  return Number.isFinite(n) && n >= 0 && n <= 7 ? `tt-q${n}` : 'tt-q1';
}

function renderTooltip(info, fallbackName, message) {
  const tip = ensureTooltip();
  clear(tip);
  const header = h('div', 'tt-header');
  if (info && info.icon) {
    const img = document.createElement('img');
    img.className = 'tt-icon';
    img.src = ICON_URL(info.icon);
    img.alt = '';
    img.width = 48;
    img.height = 48;
    img.loading = 'lazy';
    header.appendChild(img);
  }
  const name = info && info.name ? info.name : (fallbackName || 'Item');
  header.appendChild(h('div', `tt-name ${qualityClass(info ? info.q : 1)}`, name));
  tip.appendChild(header);

  if (info && Array.isArray(info.lines)) {
    for (const line of info.lines) {
      if (line.k === 'hr') {
        tip.appendChild(h('div', 'tt-divider'));
        continue;
      }
      const row = h('div', 'tt-row');
      if (line.k === 'money' && typeof line.m === 'number') {
        row.appendChild(h('span', 'tt-label', line.t || 'Sell Price:'));
        row.appendChild(h('span', 'tt-money', formatCurrency(line.m)));
      } else {
        row.appendChild(h('span', colorClass(line.c), line.t || ''));
        if (line.r) row.appendChild(h('span', 'tt-right', line.r));
      }
      tip.appendChild(row);
    }
  } else {
    tip.appendChild(h('div', 'tt-row tt-gray', message || 'Loading item…'));
  }

  const foot = h('div', 'tt-foot');
  foot.appendChild(h('span', null, 'Prices: '));
  const link = h('a', null, 'Data by Umbral Market');
  link.href = UMBRAL_URL;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  foot.appendChild(link);
  tip.appendChild(foot);
}

function positionTooltip(anchor) {
  if (!anchor || !anchor.isConnected) return;
  const tip = ensureTooltip();
  tip.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  let left = rect.left;
  let top = rect.bottom + 8;
  if (left + tipRect.width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - tipRect.width - 8);
  if (top + tipRect.height > window.innerHeight - 8) top = Math.max(8, rect.top - tipRect.height - 8);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function showItemTooltip(anchor, itemId, name) {
  activeTooltipLink = anchor;
  clearTimeout(tooltipTimer);
  renderTooltip(null, name, 'Loading item…');
  positionTooltip(anchor);
  getItemInfo(itemId)
    .then((info) => {
      if (activeTooltipLink !== anchor) return;
      renderTooltip(info, name);
      positionTooltip(anchor);
    })
    .catch(() => {
      if (activeTooltipLink !== anchor) return;
      renderTooltip(null, name, 'Item details unavailable (offline?)');
      positionTooltip(anchor);
    });
}

function scheduleHideTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTimer = setTimeout(() => {
    if (tooltipEl) tooltipEl.classList.add('hidden');
    activeTooltipLink = null;
  }, 180);
}

function hideTooltipNow() {
  clearTimeout(tooltipTimer);
  if (tooltipEl) tooltipEl.classList.add('hidden');
  activeTooltipLink = null;
}

function bindItemHover(link, itemId, name) {
  link.addEventListener('mouseenter', () => showItemTooltip(link, itemId, name));
  link.addEventListener('mouseleave', scheduleHideTooltip);
  link.addEventListener('focus', () => showItemTooltip(link, itemId, name));
  link.addEventListener('blur', scheduleHideTooltip);
  link.addEventListener('click', hideTooltipNow);
}

function itemLink(itemId, text) {
  if (itemId === null || itemId === undefined) return text;
  const link = h('a', 'item-link', text);
  link.href = `${UMBRAL_ITEM_URL}${encodeURIComponent(String(itemId))}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  bindItemHover(link, itemId, text);
  return link;
}

function skillRangeLabel() {
  const to = state.to === null ? 'cap' : state.to;
  return `${state.from}→${to}`;
}

function renderList(resp) {
  const tbody = $('profession-rows');
  clear(tbody);
  const rows = resp.ok ? resp.rows : [];
  $('list-count').textContent = resp.ok ? `${rows.length} professions · skill ${skillRangeLabel()}` : 'error';
  $('list-empty').classList.toggle('hidden', !resp.ok || rows.length > 0);

  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.tabIndex = 0;
    tr.dataset.name = row.name;
    if (row.name === state.selected) tr.classList.add('selected');

    const nameCell = h('td');
    nameCell.appendChild(h('span', 'prof-name', row.name));

    const costCell = h('td', 'num');
    if (row.cheapest !== null && row.cheapest !== undefined) {
      costCell.appendChild(h('span', 'cost', row.cheapest_text));
      const netEl = h('span', 'sidebar-net muted', '');
      costCell.appendChild(netEl);
      attachSidebarNet(row, netEl);
    } else {
      costCell.appendChild(h('span', 'cost none', row.cheapest_text || '—'));
    }

    tr.append(nameCell, costCell);

    const activate = () => {
      state.selected = row.name;
      updateSelectedRow();
      refreshPlan();
    };
    tr.addEventListener('click', activate);
    tr.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activate();
      }
    });
    tbody.appendChild(tr);
  }
}

function updateSelectedRow() {
  for (const tr of $('profession-rows').children) {
    tr.classList.toggle('selected', tr.dataset.name === state.selected);
  }
}

function recipeCostCell(step) {
  if (step.recipe_cost > 0) return step.recipe_cost_text;
  if (!step.needs_recipe_item) {
    const tag = h('span', 'trainer-tag', 'trainer');
    tag.title = 'Trainer-taught recipe: no recipe item purchase; trainer rank fees are included in the plan total.';
    return tag;
  }
  return step.recipe_cost_text;
}

function reagentsCell(step) {
  const materials = step.materials || [];
  if (materials.length === 0) return '-';
  const crafts = Math.ceil(Number(step.crafts) || 0);
  const wrap = h('div', 'reagent-list');
  for (const m of materials) {
    const line = h('div', 'reagent-line');
    line.appendChild(itemLink(m.item_id, m.name));
    line.appendChild(h('span', 'qty', ` \u00d7${m.quantity * crafts}`));
    wrap.appendChild(line);
  }
  return wrap;
}

function stepVendorRecovery(step) {
  if (step.item_id === null || step.item_id === undefined) return Promise.resolve(0);
  return getItemInfo(step.item_id)
    .then((info) => {
      const unit = vendorSellPrice(info);
      if (unit === null) return 0;
      const crafts = Math.ceil(Number(step.crafts) || 0);
      const perCraft = Math.max(1, Math.trunc(Number(step.product_quantity) || 1));
      return unit * crafts * perCraft;
    })
    .catch(() => null);
}

function netTotalCell(step) {
  if (step.item_id === null || step.item_id === undefined) return step.total_text;
  const cell = h('span', 'net-total muted', 'loading…');
  bindItemHover(cell, step.item_id, step.recipe);
  const crafts = Math.ceil(Number(step.crafts) || 0);
  const perCraft = Math.max(1, Math.trunc(Number(step.product_quantity) || 1));
  getItemInfo(step.item_id)
    .then((info) => {
      if (!cell.isConnected) return;
      const unit = vendorSellPrice(info);
      const produced = crafts * perCraft;
      const vendorTotal = unit === null ? 0 : unit * produced;
      const net = step.total - vendorTotal;
      cell.textContent = formatCurrency(net);
      const unitText = unit === null ? 'no vendor sell price' : `${formatCurrency(unit)} each`;
      cell.title = `Step total ${step.total_text} − vendor recovery ${formatCurrency(vendorTotal)} `
        + `(${unitText} × ${produced} produced) = ${formatCurrency(net)}`;
      cell.classList.remove('muted');
      if (net < 0) cell.classList.add('profit');
    })
    .catch(() => {
      if (!cell.isConnected) return;
      cell.textContent = step.total_text;
      cell.title = 'Item details unavailable; showing step total';
    });
  return cell;
}

function showNetValue(netEl, total, totalText, vendorTotal) {
  const net = total - vendorTotal;
  netEl.textContent = `(net ${formatCurrency(net)})`;
  netEl.title = `Total ${totalText} − total vendor recovery ${formatCurrency(vendorTotal)} = ${formatCurrency(net)}`;
  netEl.classList.remove('muted');
  if (net < 0) netEl.classList.add('profit');
}

function attachPlanNet(resp, netEl) {
  if (resp.steps.length === 0) return;
  netEl.textContent = '(net …)';
  Promise.all(resp.steps.map((step) => stepVendorRecovery(step))).then((values) => {
    if (!netEl.isConnected) return;
    if (values.some((value) => value === null)) {
      netEl.textContent = '(net n/a)';
      return;
    }
    const vendorTotal = values.reduce((sum, value) => sum + value, 0);
    showNetValue(netEl, resp.total, resp.total_text, vendorTotal);
  });
}

function attachSidebarNet(row, netEl) {
  if (row.cheapest === null || row.cheapest === undefined) return;
  let plan;
  try {
    const to = state.to === null ? 0 : state.to;
    plan = state.planner.plan(state.ruleset, state.faction, row.name, state.level, state.from, to);
  } catch {
    return;
  }
  if (!plan || !plan.ok || plan.gathering || !Array.isArray(plan.steps) || plan.steps.length === 0) return;
  netEl.textContent = '(net …)';
  Promise.all(plan.steps.map((step) => stepVendorRecovery(step))).then((values) => {
    if (!netEl.isConnected) return;
    if (values.some((value) => value === null)) {
      netEl.textContent = '(net n/a)';
      return;
    }
    const vendorTotal = values.reduce((sum, value) => sum + value, 0);
    showNetValue(netEl, plan.total, plan.total_text, vendorTotal);
  });
}

function buildShoppingList(steps) {
  const totals = new Map();
  const stock = new Map();
  for (const step of steps) {
    const crafts = Math.ceil(Number(step.crafts) || 0);
    for (const m of step.materials || []) {
      const key = m.item_id !== null && m.item_id !== undefined ? `id:${m.item_id}` : `name:${m.name}`;
      let qty = m.quantity * crafts;
      const have = stock.get(key) || 0;
      if (have > 0) {
        const used = Math.min(qty, have);
        stock.set(key, have - used);
        qty -= used;
      }
      if (qty <= 0) continue;
      const prev = totals.get(key);
      if (prev) prev.quantity += qty;
      else totals.set(key, { name: m.name, item_id: m.item_id, quantity: qty });
    }
    if (step.item_id !== null && step.item_id !== undefined) {
      const key = `id:${step.item_id}`;
      const perCraft = Math.max(1, Math.trunc(Number(step.product_quantity) || 1));
      stock.set(key, (stock.get(key) || 0) + crafts * perCraft);
    }
  }
  return [...totals.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function appendEstimateNote(body) {
  const note = h(
    'p',
    'plan-note',
    'Estimate: expected crafts use orange = 100% and yellow/green chance = (grey − skill) / (grey − yellow); '
      + 'trainer recipe orange is approximated as yellow − 30; crafted products left over from earlier steps cover later reagents, '
      + 'so recipe choice also credits products the remaining plan needs; alternating producer/consumer steps are grouped into contiguous recipe blocks when the shorter plan is cheaper or within 10% of that skill range\'s cost; '
      + 'per-step cost rounded up to copper; AH prices from Umbral Market. Prices: ',
  );
  const link = h('a', null, 'Data by Umbral Market');
  link.href = UMBRAL_URL;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  note.appendChild(link);
  body.appendChild(note);
}

function renderPlan(resp) {
  const body = $('plan-body');
  clear(body);
  $('plan-market').textContent = `${state.ruleset} / ${state.faction}`;

  if (!resp) {
    body.appendChild(h('p', 'empty', 'Select a profession to see its rank requirements and recipe steps.'));
    return;
  }
  if (!resp.ok) {
    body.appendChild(h('p', 'message', resp.error || 'Could not compute this plan.'));
    return;
  }

  const hero = h('div', 'plan-hero');
  hero.appendChild(h('h3', null, resp.profession));
  if (!resp.gathering) {
    const totals = h('div', 'plan-totals');
    totals.appendChild(h('span', 'plan-total', resp.total_text));
    const netEl = h('span', 'plan-net muted', '');
    attachPlanNet(resp, netEl);
    totals.appendChild(netEl);
    hero.appendChild(totals);
  }
  body.appendChild(hero);

  if (resp.gathering) {
    body.appendChild(h('p', 'message good', resp.message || 'Gathering profession; it is leveled by gathering, not by crafting recipes.'));
    appendEstimateNote(body);
    return;
  }

  if (resp.max_skill <= 0) {
    body.appendChild(h('p', 'message', 'Character level 5 is required to learn this profession.'));
    appendEstimateNote(body);
    return;
  }

  const stats = h('div', 'stat-grid');
  addStat(stats, 'Skill range', `${resp.start_skill} → ${resp.max_skill}`);
  addStat(stats, 'Total (expected)', resp.total_text);
  if (resp.reuse_total > 0) addStat(stats, 'Leftovers saved', resp.reuse_total_text);
  addStat(stats, 'Min character level', String(resp.required_character_level));
  body.appendChild(stats);

  if (resp.ranks.length > 0) {
    body.appendChild(h('h3', null, 'Rank requirements'));
    body.appendChild(makeTable(
      ['Rank', 'At skill', 'Character level', 'Cost', 'Source'],
      resp.ranks.map((r) => [r.rank, String(r.at_skill), String(r.character_level), r.cost_text, r.source]),
      [false, true, true, true, false],
    ));
  }

  body.appendChild(h('h3', null, 'Recipe steps (expected crafts include failed skill-ups)'));
  if (resp.steps.length === 0) {
    body.appendChild(h('p', 'message', 'No recipe path available with the current AH prices.'));
  } else {
    body.appendChild(makeTable(
      ['Skill range', 'Recipe', 'Expected crafts', 'Craft cost', 'Recipe cost', 'Step total', 'Leftover savings', 'Total − vendor', 'Reagents (total)'],
      resp.steps.map((s) => [
        `${s.from_skill}–${s.to_skill}`,
        itemLink(s.item_id, s.recipe),
        `~${s.crafts_text}`,
        s.craft_cost_text,
        recipeCostCell(s),
        s.total_text,
        s.reuse_savings > 0 ? s.reuse_savings_text : '-',
        netTotalCell(s),
        reagentsCell(s),
      ]),
      [true, false, true, true, true, true, true, true, false],
    ));
    body.appendChild(h(
      'p',
      'plan-note',
      'Craft cost is the AH cost of the recipe reagents per craft; Step total subtracts Leftover savings from products already crafted by earlier steps. '
        + 'Reagents show the total quantity for whole crafts (expected crafts rounded up), before leftover reuse. '
        + 'Total − vendor = step total minus the minimum recovery from selling the items produced by those whole crafts (vendor sell price × quantity × crafts); green means it profits. '
        + 'Recipe cost "trainer" means the recipe is taught by a trainer (no recipe item to buy); '
        + 'trainer/book/quest rank fees are included in the plan total. Non-zero recipe costs are one-time recipe item purchases.',
    ));

    const shopping = buildShoppingList(resp.steps);
    if (shopping.length > 0) {
      body.appendChild(h('h3', null, 'Reagents to buy'));
      body.appendChild(makeTable(
        ['Reagent', 'Quantity'],
        shopping.map((m) => [itemLink(m.item_id, m.name), String(m.quantity)]),
        [false, true],
      ));
      body.appendChild(h(
        'p',
        'plan-note',
        'Quantities are for whole crafts (each step\'s expected crafts rounded up) after subtracting products crafted by earlier steps, so they may cover slightly more than the expected-cost estimate.',
      ));
    }
  }

  if (resp.covered > 0) {
    const slots = resp.max_skill - resp.start_skill;
    const leftoverNote = resp.reuse_total > 0 ? `; leftovers saved ${resp.reuse_total_text}` : '';
    body.appendChild(h(
      'p',
      'breakdown',
      `Total (expected): ${resp.total_text} — trainer/book/quest ${resp.trainer_total_text} + recipes ${resp.recipe_total_text}${leftoverNote}, `
        + `covering ${resp.covered}/${slots} skill levels.`,
    ));
  }
  appendEstimateNote(body);
}

function refreshPlan() {
  if (!state.planner || !state.selected) {
    renderPlan(null);
    return;
  }
  try {
    const to = state.to === null ? 0 : state.to;
    const resp = state.planner.plan(state.ruleset, state.faction, state.selected, state.level, state.from, to);
    renderPlan(resp);
    setError('');
  } catch (err) {
    renderPlan(null);
    setError(`Planner error: ${err.message}`);
  }
}

function refreshAll() {
  if (!state.planner) return;
  try {
    const to = state.to === null ? 0 : state.to;
    const resp = state.planner.list(state.ruleset, state.faction, state.level, state.from, to);
    state.listing = resp;
    if (!resp.ok) {
      renderList({ ok: false, rows: [] });
      setError(resp.error || 'Could not list professions.');
      renderPlan({ ok: false, error: resp.error || 'Could not list professions.' });
      return;
    }
    setError('');
    const rows = resp.rows;
    const exists = rows.some((r) => r.name === state.selected);
    if (!exists) {
      const withCost = rows.find((r) => r.cheapest !== null && r.cheapest !== undefined);
      state.selected = (withCost || rows[0])?.name || '';
    }
    renderList(resp);
    refreshPlan();
  } catch (err) {
    setError(`Planner error: ${err.message}`);
  }
}

function readSnapshotCache() {
  try {
    return localStorage.getItem(SNAPSHOT_CACHE_KEY);
  } catch {
    return null;
  }
}

function writeSnapshotCache(text) {
  try {
    localStorage.setItem(SNAPSHOT_CACHE_KEY, text);
  } catch {
    // localStorage may be unavailable or full; the live planner still has the data.
  }
}

function snapshotStamp(data) {
  const ms = Date.parse(data?.generated_at || '');
  return Number.isFinite(ms) ? ms : 0;
}

async function fetchApiText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function refreshFromApi(includeCatalog = null) {
  if (!state.planner || state.refreshing) return false;
  const ruleset = state.ruleset.trim();
  const faction = state.faction.trim();
  if (!ruleset || !faction || ruleset.toLowerCase() === 'all' || faction.toLowerCase() === 'all') {
    setError('Select a specific ruleset and faction to refresh from Umbral Market.');
    return false;
  }
  const cooldownKey = marketRefreshKey(ruleset, faction, state.region);
  const waitMs = refreshCooldownRemaining(cooldownKey);
  if (waitMs > 0) {
    setError(`Already refreshed from Umbral Market; try again in ${formatCooldown(waitMs)}.`);
    return false;
  }
  state.refreshing = true;
  updateRefreshButton();
  setError('');
  try {
    const region = state.region;
    const housesText = await fetchApiText(`${UMBRAL_API_URL}/houses?region=${encodeURIComponent(region)}`);
    const setResp = state.planner.resolveSet(housesText, ruleset);
    if (!setResp.ok) throw new Error(setResp.error || 'could not resolve the ruleset');
    if (setResp.empty) throw new Error(`the '${ruleset}' auction houses are empty`);
    const set = setResp.set;
    const doCatalog = includeCatalog === null ? !catalogIsFresh() : includeCatalog;
    const itemsUrl = `${UMBRAL_API_URL}/items?region=${encodeURIComponent(region)}&set=${encodeURIComponent(set)}&faction=${encodeURIComponent(faction)}`;
    const [recipesText, itemsText] = doCatalog
      ? await Promise.all([
        fetchApiText(`${UMBRAL_API_URL}/recipes`),
        fetchApiText(itemsUrl),
      ])
      : [null, await fetchApiText(itemsUrl)];
    const now = new Date().toISOString();
    if (doCatalog) {
      const catalogResp = state.planner.applyCatalog(recipesText, itemsText, now);
      if (!catalogResp.ok) throw new Error(catalogResp.error || 'could not merge the recipe catalog');
    }
    const priceResp = state.planner.applyPrices(ruleset, faction, itemsText, now);
    if (!priceResp.ok) throw new Error(priceResp.error || 'could not merge auction-house prices');
    const text = state.planner.snapshotText();
    const data = JSON.parse(text);
    state.data = data;
    writeSnapshotCache(text);
    state.refreshCooldowns[cooldownKey] = Date.now();
    saveRefreshCooldowns();
    const keepRuleset = state.ruleset;
    const keepFaction = state.faction;
    populateControls(keepRuleset, keepFaction);
    renderMeta();
    refreshAll();
    setError('');
    return true;
  } catch (err) {
    setError(`Could not refresh from Umbral Market: ${err.message}`);
    return false;
  } finally {
    state.refreshing = false;
    updateRefreshButton();
  }
}

function autoRefreshIfNeeded() {
  if (!state.planner || state.refreshing) return;
  const ruleset = state.ruleset.trim();
  const faction = state.faction.trim();
  if (!ruleset || !faction || ruleset.toLowerCase() === 'all' || faction.toLowerCase() === 'all') return;
  if (catalogIsFresh() && marketIsFresh()) return;
  refreshFromApi();
}

function bindEvents() {
  $('refresh-button')?.addEventListener('click', () => {
    refreshFromApi();
  });
  $('region')?.addEventListener('change', (event) => {
    state.region = event.target.value;
    renderMeta();
    updateRefreshButton();
    refreshFromApi();
  });
  $('ruleset').addEventListener('change', (event) => {
    state.ruleset = event.target.value;
    populateFactions(state.faction);
    renderMeta();
    updateRefreshButton();
    refreshAll();
    autoRefreshIfNeeded();
  });
  $('faction').addEventListener('change', (event) => {
    state.faction = event.target.value;
    renderMeta();
    updateRefreshButton();
    refreshAll();
    autoRefreshIfNeeded();
  });

  const levelInput = $('character-level');
  const updateLevel = () => {
    const raw = levelInput.value.trim();
    if (raw === '') return;
    const value = Number(raw);
    if (!Number.isFinite(value)) return;
    const level = Math.min(60, Math.max(1, Math.trunc(value)));
    if (level !== state.level) {
      state.level = level;
      refreshAll();
    }
  };
  levelInput.addEventListener('input', debounce(updateLevel, 150));

  const fromInput = $('from-skill');
  const toInput = $('to-skill');
  const updateRange = () => {
    state.from = readInt(fromInput, 1);
    state.to = toInput.value.trim() === '' ? null : readInt(toInput, 0);
    refreshAll();
  };
  fromInput.addEventListener('input', debounce(updateRange, 120));
  toInput.addEventListener('input', debounce(updateRange, 120));
}

async function init() {
  try {
    const [wasmResp, dataResp] = await Promise.all([fetch('planner.wasm'), fetch('data.json')]);
    if (!wasmResp.ok) throw new Error(`could not load planner.wasm (HTTP ${wasmResp.status})`);
    if (!dataResp.ok) throw new Error(`could not load data.json (HTTP ${dataResp.status})`);

    const [wasmBytes, dataBytes] = await Promise.all([wasmResp.arrayBuffer(), dataResp.arrayBuffer()]);
    const diskText = decoder.decode(new Uint8Array(dataBytes));
    const diskData = JSON.parse(diskText);
    let snapshotText = diskText;
    let data = diskData;
    const cachedText = readSnapshotCache();
    if (cachedText) {
      try {
        const cachedData = JSON.parse(cachedText);
        if (snapshotStamp(cachedData) > snapshotStamp(diskData)) {
          snapshotText = cachedText;
          data = cachedData;
        }
      } catch {
        // Ignore a corrupt browser cache.
      }
    }
    const { instance } = await WebAssembly.instantiate(wasmBytes, {});
    const planner = new Planner(instance);
    planner.load(encoder.encode(snapshotText));

    state.data = data;
    state.planner = planner;
    state.region = $('region')?.value || 'eu';
    populateControls();
    bindEvents();
    renderMeta();
    updateRefreshButton();
    refreshAll();
    autoRefreshIfNeeded();
  } catch (err) {
    $('status').classList.add('hidden');
    setError(
      `Could not start the planner: ${err.message}\n\n`
        + 'If you opened index.html directly from disk, serve the web/ folder over HTTP instead '
        + '(for example: npx serve web).',
    );
  }
}

init();
