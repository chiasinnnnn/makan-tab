/* Makan Tab — phone front end. Talks to the Apps Script API in config.js. */
(function () {
  'use strict';

  const API = (window.MAKAN_CONFIG || {}).apiUrl || '';
  const KEY = { token: 'mt_token', state: 'mt_state', queue: 'mt_queue' };
  const $ = (id) => document.getElementById(id);

  // ---------- identity ----------
  const params = new URLSearchParams(location.search);
  let token = params.get('k') || localStorage.getItem(KEY.token) || '';
  if (params.get('k')) localStorage.setItem(KEY.token, token);

  let state = load(KEY.state);     // { me, names, balance, meals, hasOlder }
  let queue = load(KEY.queue) || []; // meals saved on this phone, not yet uploaded
  let older = null;                // { meals, more } once "Show older" is tapped
  let fatal = '';                  // message for the gate screen

  // form state
  let editing = null;              // meal being edited, or null when adding
  let photo = null;                // add: null | dataUrl.  edit: 'keep' | 'remove' | dataUrl
  let items = null;                // "By item": { lines:[{name, price(cents), who}], scOn, scPct, sstOn, sstPct, receiptTotal, readFrom }
  let reading = false;             // waiting for the receipt reader
  let readError = '';

  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }

  // ---------- server ----------
  class NetError extends Error {}

  async function api(action, body) {
    if (!API || /EDIT ME/.test(API)) throw new Error('The app isn’t connected yet: paste the Apps Script URL into config.js.');
    let res, data;
    try {
      res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // keeps it a "simple" request, no CORS preflight
        body: JSON.stringify(Object.assign({ token: token, action: action }, body || {})),
      });
      data = await res.json();
    } catch (e) {
      throw new NetError('No connection.');
    }
    if (!data.ok) throw new Error(data.error);
    return data.data;
  }

  function setState(s) { state = s; save(KEY.state, s); }

  async function refresh() {
    if (!token) return render();
    try {
      setState(await api('state'));
      fatal = '';
      older = null;
    } catch (e) {
      if (!(e instanceof NetError)) { fatal = e.message; state = null; localStorage.removeItem(KEY.state); }
      else if (!state) fatal = 'No connection. Your tab will load when you have signal.';
    }
    render();
    flush();
  }

  let flushing = false;
  async function flush() {
    if (flushing || !queue.length || !token) return;
    flushing = true;
    try {
      while (queue.length) {
        const m = queue[0];
        try {
          setState(await api('add', { meal: m }));
        } catch (e) {
          if (e instanceof NetError) break; // try again later; keep the meal
          toast('Couldn’t save “' + (m.desc || 'meal') + '”: ' + e.message);
        }
        queue.shift();
        save(KEY.queue, queue);
        render();
      }
    } finally {
      flushing = false;
      render();
    }
  }

  // ---------- money + names ----------
  function cents(s) {
    s = String(s || '').trim().replace(/^rm\s*/i, '').replace(/,/g, '');
    if (!/^\d+(\.\d{0,2})?$|^\.\d{1,2}$/.test(s)) return NaN;
    return Math.round(parseFloat(s) * 100);
  }
  /** Like cents() but allows a leading minus, for discount lines. */
  function signedCents(s) {
    s = String(s || '').trim();
    return s.startsWith('-') ? -cents(s.slice(1)) : cents(s);
  }
  const rm = (c) => (c < 0 ? '−RM' : 'RM') + (Math.abs(c) / 100).toFixed(2);
  const plain = (c) => (c / 100).toFixed(2);
  const otherOf = (p) => (p === 'sin' ? 'ying' : 'sin');
  const nameOf = (p) => (p === state.me ? 'You' : state.names[p]);
  const lower = (p) => (p === state.me ? 'you' : state.names[p]);

  /** > 0: the other person owes me. */
  function myNet(meals) {
    let net = 0; // > 0: ying owes sin
    meals.forEach((m) => { net += m.payer === 'sin' ? m.yingShare : -m.sinShare; });
    return state.me === 'sin' ? net : -net;
  }
  function myEffect(m) {
    return m.payer === state.me ? m[otherOf(state.me) + 'Share'] : -m[state.me + 'Share'];
  }
  function halfSplit(total, payer) {
    const non = Math.floor(total / 2); // odd sen goes to the payer
    const pay = total - non;
    return payer === 'sin' ? { sin: pay, ying: non } : { sin: non, ying: pay };
  }
  /**
   * Service charge on the item subtotal, then SST on (subtotal + service charge).
   * Other person's part rounded to the sen; payer takes the rest.
   * Must match itemSplit_() in Code.gs exactly.
   */
  function itemSplit(it, payer) {
    const base = { sin: 0, ying: 0 };
    it.lines.forEach((l) => {
      if (l.who === 'both') { base.sin += l.price / 2; base.ying += l.price / 2; } else base[l.who] += l.price;
    });
    const m = (1 + it.sc / 100) * (1 + it.sst / 100);
    const total = Math.round((base.sin + base.ying) * m);
    const other = otherOf(payer);
    const out = { total: total };
    out[other] = Math.round(base[other] * m);
    out[payer] = total - out[other];
    return out;
  }

  // ---------- dates ----------
  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function fmtDay(s) {
    const p = s.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  function fmtStamp(iso) {
    return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- main screen ----------
  function render() {
    const app = $('app');
    $('addBtn').hidden = !(token && state);

    if (!token) return gate('Open your private link',
      'Makan Tab works from the personal link you were sent. Open that link on this phone once, then tap Share and Add to Home Screen.');
    if (fatal && !state) return gate('Can’t open your tab', fatal);
    if (!state) { app.innerHTML = '<p class="loading">Opening your tab…</p>'; return; }

    const pending = queue.map((q) => Object.assign({}, q, { pending: true, hasPhoto: !!q.photo }));
    const all = sortMeals(state.meals.concat(pending));
    const net = myNet(all);
    const other = state.names[otherOf(state.me)];

    let cls = '', who;
    if (net > 0) who = other + ' owes you';
    else if (net < 0) { cls = 'owe'; who = 'You owe ' + other; }
    else { cls = 'square'; who = 'All square with ' + other; }

    const n = state.meals.length;
    let html =
      '<section class="board ' + cls + '">' +
        '<p class="who">' + esc(who) + '</p>' +
        '<p class="amt"><small>RM</small>' + plain(Math.abs(net)) + '</p>' +
        '<div class="board-row">' +
          '<p class="sub">' + (n ? n + (n === 1 ? ' meal' : ' meals') + ' since you last settled' : 'Nothing to settle') + '</p>' +
          (n ? '<button type="button" class="settle-btn" id="settleBtn">Settle up</button>' : '') +
        '</div>' +
      '</section>';

    if (queue.length) {
      html += '<button type="button" class="sync link-btn" id="syncBtn">' + queue.length +
        (queue.length === 1 ? ' meal' : ' meals') + ' waiting to sync. Tap to retry.</button>';
    }

    if (all.length) {
      html += '<section class="receipt" aria-label="Unsettled meals">' + all.map(mealRow).join('') + '</section>';
    } else {
      html += '<p class="empty">No meals yet. Tap Add meal after your next makan.</p>';
    }

    if (older) {
      const groups = {};
      older.meals.forEach((m) => { (groups[m.settledAt] = groups[m.settledAt] || []).push(m); });
      Object.keys(groups).forEach((at) => {
        html += '<section class="receipt settled"><h3>Settled ' + esc(at ? fmtStamp(at) : '') + '</h3>' +
          groups[at].map((m) => mealRow(m, true)).join('') + '</section>';
      });
      if (older.more) html += '<button type="button" class="older-btn" id="olderBtn">Show more</button>';
    } else if (state.hasOlder) {
      html += '<button type="button" class="older-btn" id="olderBtn">Show older</button>';
    }

    app.innerHTML = html;
  }

  function gate(title, text) {
    $('addBtn').hidden = true;
    $('app').innerHTML = '<section class="gate"><h1>' + esc(title) + '</h1><p>' + esc(text) + '</p></section>';
  }

  function sortMeals(list) {
    return list.slice().sort((a, b) =>
      a.date !== b.date ? (a.date < b.date ? 1 : -1) : ((a.createdAt || '') < (b.createdAt || '') ? 1 : -1));
  }

  function mealRow(m, settled) {
    const eff = myEffect(m);
    const effCls = eff > 0 ? 'plus' : eff < 0 ? 'minus' : 'zero';
    const effTxt = eff > 0 ? '+' + rm(eff) : eff < 0 ? '−' + rm(-eff) : 'RM0.00';
    const half = halfSplit(m.total, m.payer);
    const split = m.items ? 'split by item'
      : half.sin === m.sinShare ? 'half each'
      : 'your part ' + rm(m[state.me + 'Share']) + ', ' + state.names[otherOf(state.me)] + '’s ' + rm(m[otherOf(state.me) + 'Share']);
    let meta = fmtDay(m.date) + '. ' + nameOf(m.payer) + ' paid ' + rm(m.total) + ', ' + split + '.';
    if (m.editedBy) meta += ' Edited by ' + lower(m.editedBy) + '.';
    const tags = (m.hasPhoto ? '<span class="tag">photo</span>' : '') +
      (m.pending ? '<span class="tag wait">waiting to sync</span>' : '');
    const inner =
      '<span class="desc">' + esc(m.desc || 'Meal') + tags + '</span>' +
      '<span class="eff ' + effCls + '">' + effTxt + '</span>' +
      '<span class="meta">' + esc(meta) + '</span>';
    if (settled) return '<div class="meal">' + inner + '</div>';
    return '<button type="button" class="meal" data-id="' + esc(m.id) + '"' +
      (m.pending ? ' data-pending="1"' : '') + '>' + inner + '</button>';
  }

  $('app').addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.id === 'settleBtn') return openSettle();
    if (t.id === 'syncBtn') return flush();
    if (t.id === 'olderBtn') return loadOlder(t);
    if (t.classList.contains('meal')) {
      if (t.dataset.pending) return toast('This meal is saved on your phone and will upload when you have signal.');
      const m = state.meals.find((x) => x.id === t.dataset.id);
      if (m) openMeal(m);
    }
  });

  async function loadOlder(btn) {
    btn.disabled = true;
    try {
      const page = await api('history', { offset: older ? older.meals.length : 0 });
      older = { meals: (older ? older.meals : []).concat(page.meals), more: page.more };
      render();
    } catch (e) {
      btn.disabled = false;
      toast(e instanceof NetError ? 'No connection. Try again when you have signal.' : e.message);
    }
  }

  // ---------- add / edit sheet ----------
  const sheet = $('mealSheet');
  const f = {
    total: $('fTotal'), desc: $('fDesc'), date: $('fDate'), file: $('fPhoto'),
  };

  $('addBtn').addEventListener('click', () => openMeal(null));

  function emptyItems() {
    return { lines: [], scOn: false, scPct: 10, sstOn: false, sstPct: 6, receiptTotal: 0, readFrom: null };
  }

  function openMeal(m) {
    editing = m;
    $('mealTitle').textContent = m ? 'Edit meal' : 'Add meal';
    $('saveBtn').textContent = m ? 'Save changes' : 'Save meal';
    $('deleteBtn').hidden = !m;
    $('formError').textContent = '';

    const me = state.me, other = otherOf(me);
    $('fPayer').innerHTML =
      '<label><input type="radio" name="payer" value="' + me + '"><span>Me</span></label>' +
      '<label><input type="radio" name="payer" value="' + other + '"><span>' + esc(state.names[other]) + '</span></label>';

    const payer = m ? m.payer : me;
    sheet.querySelector('input[name=payer][value=' + payer + ']').checked = true;
    f.total.value = m ? plain(m.total) : '';
    f.desc.value = m ? m.desc : '';
    f.date.value = m ? m.date : today();

    items = null;
    reading = false;
    readError = '';
    const isHalf = !m || (!m.items && halfSplit(m.total, m.payer).sin === m.sinShare);
    if (m && m.items) {
      items = {
        lines: m.items.lines.map((l) => Object.assign({}, l)),
        scOn: m.items.sc > 0, scPct: m.items.sc || 10,
        sstOn: m.items.sst > 0, sstPct: m.items.sst || 6,
        receiptTotal: m.items.receiptTotal || 0, readFrom: 'keep',
      };
    } else if (m && !isHalf) {
      // An older uneven split with no item list: show it as two lines so it can still be edited.
      items = emptyItems();
      items.lines = [
        { name: state.names.sin + '’s part', price: m.sinShare, who: 'sin' },
        { name: state.names.ying + '’s part', price: m.yingShare, who: 'ying' },
      ];
    }
    sheet.querySelector('input[name=mode][value=' + (isHalf ? 'half' : 'items') + ']').checked = true;
    photo = m ? 'keep' : null;

    $('editMeta').textContent = m
      ? 'Added by ' + lower(m.createdBy) + (m.editedBy ? '. Last edited by ' + lower(m.editedBy) + '.' : '.')
      : '';
    syncSplitUi();
    renderPhoto();
    openSheet(sheet);
  }

  const payerVal = () => sheet.querySelector('input[name=payer]:checked').value;
  const modeVal = () => sheet.querySelector('input[name=mode]:checked').value;
  const freshPhoto = () => typeof photo === 'string' && photo.startsWith('data:');

  function syncSplitUi() {
    const byItem = modeVal() === 'items';
    $('itemsBox').hidden = !byItem;
    $('halfHint').hidden = byItem;
    f.total.readOnly = byItem;
    if (byItem) {
      if (!items) items = emptyItems();
      renderItems();
      // Snapped a receipt and have no items yet? Read it straight away.
      if (!items.lines.length && !reading && freshPhoto() && items.readFrom !== photo) readReceipt();
      return;
    }
    const total = cents(f.total.value);
    if (!(total > 0)) { $('halfHint').textContent = 'Each of you pays half.'; return; }
    const h = halfSplit(total, payerVal());
    $('halfHint').textContent = h.sin === h.ying
      ? 'Each of you pays ' + rm(h.sin) + '.'
      : state.names.sin + ' pays ' + rm(h.sin) + ', ' + state.names.ying + ' pays ' + rm(h.ying) + '.';
  }

  f.total.addEventListener('input', syncSplitUi);
  sheet.addEventListener('change', (e) => {
    if (e.target.name === 'mode') syncSplitUi();
    if (e.target.name === 'payer') { if (modeVal() === 'items') updateItemsSummary(); else syncSplitUi(); }
  });

  // ---------- "By item" ----------
  function renderItems() {
    const box = $('itemsBox');
    const me = state.me, other = otherOf(me);
    const whoBtn = (i, val, label, cur) =>
      '<button type="button" data-act="who" data-i="' + i + '" data-who="' + val + '" aria-pressed="' + (cur === val) + '">' + esc(label) + '</button>';
    let html = '';

    if (reading) html += '<p class="reading">Reading the receipt…</p>';
    if (readError) html += '<p class="form-error">' + esc(readError) + '</p>';

    if (!items.lines.length && !reading) {
      html += '<p class="hint">Snap the receipt and the items fill in by themselves, or add them yourself.</p>' +
        '<button type="button" class="photo-add" data-act="snap">Snap receipt</button>';
    }
    if (items.lines.length && freshPhoto() && items.readFrom !== photo && !reading) {
      html += '<button type="button" class="link-btn" data-act="reread">Read the new photo (replaces these items)</button>';
    }

    items.lines.forEach((l, i) => {
      html +=
        '<div class="line">' +
          '<input class="l-name" data-i="' + i + '" data-f="name" value="' + esc(l.name) + '" placeholder="Item" aria-label="Item name">' +
          '<span class="l-price">RM<input data-i="' + i + '" data-f="price" inputmode="decimal" value="' +
            (Number.isFinite(l.price) ? (l.price / 100).toFixed(2) : '') + '" placeholder="0.00" aria-label="Price"></span>' +
          '<button type="button" class="l-del" data-act="del" data-i="' + i + '" aria-label="Remove item">×</button>' +
          '<div class="who" role="group" aria-label="Whose item">' +
            whoBtn(i, me, 'Me', l.who) + whoBtn(i, other, state.names[other], l.who) + whoBtn(i, 'both', 'Split', l.who) +
          '</div>' +
        '</div>';
    });
    if (!reading) html += '<button type="button" class="add-line" data-act="add">Add item</button>';

    html +=
      '<div class="taxes">' +
        '<label class="tax"><input type="checkbox" data-tax="sc"' + (items.scOn ? ' checked' : '') + '> Service charge' +
          '<span class="pct"><input data-pct="sc" inputmode="decimal" value="' + items.scPct + '" aria-label="Service charge percent">%</span></label>' +
        '<label class="tax"><input type="checkbox" data-tax="sst"' + (items.sstOn ? ' checked' : '') + '> SST' +
          '<span class="pct"><input data-pct="sst" inputmode="decimal" value="' + items.sstPct + '" aria-label="SST percent">%</span></label>' +
      '</div>' +
      '<p class="item-sum" id="itemSum"></p>';

    box.innerHTML = html;
    updateItemsSummary();
  }

  /** The item list as the server wants it, or throws a message for the person. */
  function itemsPayload() {
    const lines = items.lines.filter((l) => l.name.trim() || Number.isFinite(l.price));
    if (!lines.length) throw new Error('Add at least one item, or snap the receipt.');
    if (lines.some((l) => !Number.isFinite(l.price))) throw new Error('One of the prices isn’t a number. Use a minus sign for discounts, like -5.00.');
    const pct = (on, v) => (on ? Number(v) || 0 : 0);
    return {
      lines: lines.map((l) => ({ name: l.name.trim(), price: l.price, who: l.who })),
      sc: pct(items.scOn, items.scPct), sst: pct(items.sstOn, items.sstPct),
      receiptTotal: items.receiptTotal || 0,
    };
  }

  function updateItemsSummary() {
    const out = $('itemSum');
    if (!out) return;
    let it;
    try { it = itemsPayload(); } catch (x) { out.textContent = items.lines.length ? x.message : ''; f.total.value = ''; return; }
    const c = itemSplit(it, payerVal());
    f.total.value = plain(c.total);
    const me = state.me, other = otherOf(me);
    let txt = 'You pay ' + rm(c[me]) + ', ' + state.names[other] + ' pays ' + rm(c[other]) + '.';
    if (it.receiptTotal && it.receiptTotal !== c.total) {
      txt += ' The receipt says ' + rm(it.receiptTotal) + '; a few sen off is normal rounding. A bigger gap means an item or the tax needs checking.';
    }
    out.textContent = txt;
  }

  $('itemsBox').addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.f) {
      const l = items.lines[+t.dataset.i];
      if (t.dataset.f === 'name') l.name = t.value;
      else l.price = t.value.trim() === '' ? NaN : signedCents(t.value);
    }
    if (t.dataset.pct) items[t.dataset.pct + 'Pct'] = t.value;
    updateItemsSummary();
  });
  $('itemsBox').addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.tax) { items[t.dataset.tax + 'On'] = t.checked; updateItemsSummary(); }
  });
  $('itemsBox').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const i = +b.dataset.i;
    switch (b.dataset.act) {
      case 'who': items.lines[i].who = b.dataset.who; break;
      case 'del': items.lines.splice(i, 1); break;
      case 'add':
        items.lines.push({ name: '', price: NaN, who: 'both' });
        renderItems();
        $('itemsBox').querySelectorAll('.l-name')[items.lines.length - 1].focus();
        return;
      case 'snap': f.file.click(); return;
      case 'reread': readReceipt(); return;
    }
    renderItems();
  });

  async function readReceipt() {
    const mine = items;
    mine.readFrom = photo;
    reading = true;
    readError = '';
    renderItems();
    try {
      const r = await api('readReceipt', { image: photo });
      if (mine !== items) return; // form was closed or reopened meanwhile
      mine.lines = r.lines.map((l) => ({ name: l.name, price: l.price, who: 'both' }));
      mine.scOn = r.sc > 0; if (r.sc) mine.scPct = r.sc;
      mine.sstOn = r.sst > 0; if (r.sst) mine.sstPct = r.sst;
      mine.receiptTotal = r.receiptTotal;
      if (!r.lines.length) readError = 'No items found on that photo. Try a clearer photo, or add the items yourself.';
    } catch (x) {
      if (mine !== items) return;
      readError = x instanceof NetError
        ? 'Reading the receipt needs signal. Add the items yourself, or save with Half each and edit later.'
        : x.message;
    }
    reading = false;
    renderItems();
  }

  function collect() {
    const payer = payerVal();
    let total, sin, ying, it = null;
    if (modeVal() === 'half') {
      total = cents(f.total.value);
      if (!(total > 0)) throw new Error('Enter the total, like 42.50.');
      const h = halfSplit(total, payer); sin = h.sin; ying = h.ying;
    } else {
      if (reading) throw new Error('Still reading the receipt. One moment.');
      it = itemsPayload();
      const c = itemSplit(it, payer);
      total = c.total; sin = c.sin; ying = c.ying;
      if (!(total > 0)) throw new Error('The total has to be above RM0.');
      if (sin < 0 || ying < 0) throw new Error('Someone’s part is below RM0. Check who the discount belongs to.');
    }
    if (!f.date.value) throw new Error('Pick a date.');
    return {
      id: editing ? editing.id : 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      date: f.date.value, payer: payer, desc: f.desc.value.trim(),
      total: total, sinShare: sin, yingShare: ying, items: it,
    };
  }

  $('mealForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('formError');
    let meal;
    try { meal = collect(); } catch (x) { err.textContent = x.message; return; }
    err.textContent = '';

    if (!editing) {
      meal.photo = photo;
      meal.createdAt = new Date().toISOString();
      queue.push(meal);
      if (!save(KEY.queue, queue)) {
        queue.pop();
        err.textContent = 'Your phone storage for this app is full. Remove the photo and try again.';
        return;
      }
      sheet.close();
      render();
      toast(navigator.onLine === false ? 'Saved on your phone. It will upload when you have signal.' : 'Meal saved.');
      flush();
      return;
    }

    const btn = $('saveBtn');
    btn.disabled = true;
    try {
      setState(await api('update', { meal: meal, photo: photo }));
      sheet.close();
      render();
      toast('Changes saved.');
    } catch (x) {
      err.textContent = x instanceof NetError ? 'No connection. Changes need signal, try again in a moment.' : x.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('deleteBtn').addEventListener('click', async () => {
    if (!editing || !confirm('Delete “' + (editing.desc || 'this meal') + '”? This can’t be undone.')) return;
    const btn = $('deleteBtn');
    btn.disabled = true;
    try {
      setState(await api('delete', { id: editing.id }));
      sheet.close();
      render();
      toast('Meal deleted.');
    } catch (x) {
      $('formError').textContent = x instanceof NetError ? 'No connection. Try again when you have signal.' : x.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- photo ----------
  function renderPhoto() {
    const box = $('photoBox');
    const fresh = typeof photo === 'string' && photo.startsWith('data:');
    if (fresh) {
      box.innerHTML = '<div class="photo-row"><img src="' + photo + '" alt="Receipt photo preview" data-view="fresh">' +
        '<button type="button" class="link-btn" data-photo="remove">Remove</button></div>';
    } else if (editing && editing.hasPhoto && photo === 'keep') {
      box.innerHTML = '<div class="photo-row"><button type="button" class="link-btn" data-photo="view">View photo</button>' +
        '<button type="button" class="link-btn" data-photo="pick">Replace</button>' +
        '<button type="button" class="link-btn" data-photo="remove">Remove</button></div>';
    } else {
      box.innerHTML = '<button type="button" class="photo-add" data-photo="pick">Add receipt photo</button>';
    }
  }

  $('photoBox').addEventListener('click', async (e) => {
    const img = e.target.closest('[data-view]');
    if (img) return showPhoto(photo);
    const b = e.target.closest('[data-photo]');
    if (!b) return;
    const act = b.dataset.photo;
    if (act === 'pick') f.file.click();
    if (act === 'remove') {
      photo = editing ? (editing.hasPhoto ? 'remove' : 'keep') : null;
      renderPhoto();
      if (modeVal() === 'items') renderItems();
    }
    if (act === 'view') {
      b.disabled = true; b.textContent = 'Loading…';
      try { showPhoto((await api('photo', { id: editing.id })).dataUrl); }
      catch (x) { toast(x instanceof NetError ? 'No connection. Photos need signal.' : x.message); }
      finally { b.disabled = false; b.textContent = 'View photo'; }
    }
  });

  f.file.addEventListener('change', async () => {
    const file = f.file.files[0];
    f.file.value = '';
    if (!file) return;
    try {
      photo = await shrink(file);
      renderPhoto();
      if (modeVal() === 'items') syncSplitUi(); // By item: read the receipt straight away
    }
    catch (x) { $('formError').textContent = x.message; }
  });

  /** Resize to max 1400px on the long side, JPEG ~70%: a 4 MB iPhone shot becomes ~250 KB. */
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * s);
        c.height = Math.round(img.naturalHeight * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.7));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That photo couldn’t be opened. Try another one.')); };
      img.src = url;
    });
  }

  function showPhoto(src) {
    $('photoImg').src = src;
    openSheet($('photoView'));
  }

  // ---------- settle ----------
  const settleSheet = $('settleSheet');
  function openSettle() {
    if (queue.length) return toast('Wait until the meals on your phone have synced, then settle.');
    const net = myNet(state.meals);
    const other = state.names[otherOf(state.me)];
    const n = state.meals.length;
    $('settleLine').textContent = net > 0 ? other + ' pays you ' + rm(net) + '.'
      : net < 0 ? 'You pay ' + other + ' ' + rm(-net) + '.'
      : 'You’re all square.';
    $('settleNote').textContent = 'This closes ' + n + (n === 1 ? ' meal' : ' meals') +
      ', deletes their receipt photos, and emails you both. Do it once the money has been sent.';
    $('settleError').textContent = '';
    openSheet(settleSheet);
  }

  $('settleGo').addEventListener('click', async () => {
    const btn = $('settleGo');
    btn.disabled = true;
    try {
      setState(await api('settle', { expected: Math.abs(myNet(state.meals)) }));
      older = null;
      settleSheet.close();
      render();
      toast('Settled. You both got an email.');
    } catch (x) {
      if (!(x instanceof NetError)) { refresh(); }
      $('settleError').textContent = x instanceof NetError ? 'No connection. Try again when you have signal.' : x.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- shared bits ----------
  // iPhone Safari scrolls the page behind an open sheet. Pin the page in place while any sheet is open.
  let pinnedY = 0;
  function openSheet(d) {
    if (!document.querySelector('dialog[open]')) {
      pinnedY = window.scrollY;
      Object.assign(document.body.style, { position: 'fixed', top: -pinnedY + 'px', left: '0', right: '0' });
    }
    d.showModal();
    d.scrollTop = 0; // always start at the top, so the title and Cancel are visible
  }
  document.querySelectorAll('dialog').forEach((d) => d.addEventListener('close', () => {
    if (document.querySelector('dialog[open]')) return;
    Object.assign(document.body.style, { position: '', top: '', left: '', right: '' });
    window.scrollTo(0, pinnedY);
  }));

  document.querySelectorAll('[data-close]').forEach((b) =>
    b.addEventListener('click', () => b.closest('dialog').close()));
  // Tap anywhere closes the photo viewer. (Not the meal form: a stray tap would lose what you typed.)
  $('photoView').addEventListener('click', () => $('photoView').close());

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
  }

  window.addEventListener('online', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  render();
  refresh();
})();
