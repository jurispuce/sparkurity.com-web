// Dashboard for /stats/. Reads /api/stats and draws tiles, a per-day chart and ranked tables. No dependencies.
(function () {
  var root = document.querySelector('[data-stats]');
  if (!root) return;
  var L = JSON.parse(root.dataset.labels || '{}');
  var login = root.querySelector('[data-stats-login]');
  var body = root.querySelector('[data-stats-body]');
  var msg = root.querySelector('[data-stats-msg]');
  var KEY = 'spk-stats-token';
  var days = 30;
  var nf = new Intl.NumberFormat('en-GB');
  var regionNames = Intl.DisplayNames ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function svg(tag, attrs) {
    var n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  function token() { try { return sessionStorage.getItem(KEY) || ''; } catch (e) { return ''; } }
  function showLogin(text) { body.hidden = true; login.hidden = false; msg.textContent = text || ''; }

  function load() {
    var headers = token() ? { Authorization: 'Bearer ' + token() } : {};
    fetch('/api/stats?days=' + days, { headers: headers })
      .then(function (r) {
        if (r.status === 401) { showLogin(token() ? L.wrong_token : ''); return null; }
        if (!r.ok) throw new Error(r.status);
        return r.json();
      })
      .then(function (data) { if (data) render(data); })
      .catch(function () { showLogin(L.failed); });
  }

  function niceDate(iso) {
    return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }
  function labelFor(group, key) {
    if (group === 'referrers' && key === '(direct)') return L.direct;
    if (group === 'referrers' && key === '(internal)') return L.internal;
    if (group === 'countries') {
      if (key === '??') return L.unknown_country;
      try { return regionNames ? regionNames.of(key) : key; } catch (e) { return key; }
    }
    return key;
  }

  function render(d) {
    login.hidden = true; body.hidden = false;
    root.querySelectorAll('[data-days]').forEach(function (b) { b.setAttribute('aria-pressed', +b.dataset.days === days ? 'true' : 'false'); });
    root.querySelector('[data-stats-period]').textContent = niceDate(d.from) + ' – ' + niceDate(d.to);

    // headline tiles
    var tiles = root.querySelector('[data-stats-tiles]');
    tiles.replaceChildren();
    var topRef = d.referrers.filter(function (r) { return r.key !== '(direct)' && r.key !== '(internal)'; })[0];
    [[L.views, nf.format(d.total)],
     [L.avg, nf.format(Math.round((d.total / d.days) * 10) / 10)],
     [L.top_page, d.pages[0] ? d.pages[0].key : L.none],
     [L.top_ref, topRef ? topRef.key : L.none]].forEach(function (t) {
      var card = el('div', 'spk-card stats-tile');
      card.append(el('p', 'spk-meta', t[0]), el('p', 'stats-tile__value', t[1]));
      tiles.append(card);
    });

    chart(root.querySelector('[data-stats-chart]'), d.perDay);

    var lists = root.querySelector('[data-stats-lists]');
    lists.replaceChildren();
    ['pages', 'referrers', 'sources', 'countries', 'devices', 'events'].forEach(function (group) {
      var rows = d[group] || [];
      if (!rows.length && (group === 'sources' || group === 'events')) return;
      var card = el('div', 'spk-card stats-list' + (group === 'pages' ? ' stats-list--wide' : ''));
      card.append(el('h2', '', L[group]));
      if (!rows.length) { card.append(el('p', 'stats-msg', L.empty)); lists.append(card); return; }
      var total = rows.reduce(function (a, r) { return a + r.count; }, 0);
      var max = rows[0].count;
      var table = el('table', 'stats-table');
      rows.slice(0, group === 'pages' ? 25 : 12).forEach(function (r) {
        var tr = el('tr');
        var name = el('th', '', labelFor(group, r.key));
        name.scope = 'row'; name.title = r.key;
        var barCell = el('td', 'stats-table__bar');
        var bar = el('span');
        bar.style.width = Math.max(2, (r.count / max) * 100) + '%';
        barCell.append(bar);
        var share = Math.round((r.count / total) * 100);
        tr.append(name, barCell, el('td', 'stats-table__num', nf.format(r.count)), el('td', 'stats-table__share', share + '%'));
        table.append(tr);
      });
      card.append(table);
      lists.append(card);
    });
  }

  // one series, one axis: thin columns anchored to the baseline, recessive grid, tooltip on hover or focus
  function chart(box, perDay) {
    box.replaceChildren();
    var W = 960, H = 240, padL = 44, padR = 8, padT = 12, padB = 26;
    var max = Math.max.apply(null, perDay.map(function (p) { return p.views; }).concat([1]));
    var step = Math.pow(10, Math.floor(Math.log10(max)));
    var top = Math.ceil(max / step) * step;
    if (top / step > 5) { step *= 2; top = Math.ceil(max / step) * step; }
    if (top <= 4) { step = 1; top = Math.max(max, 2); }
    var plotW = W - padL - padR, plotH = H - padT - padB, n = perDay.length;
    var slot = plotW / n, bw = Math.max(1, Math.min(22, slot - 2));
    var s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': L.per_day });
    for (var v = 0; v <= top; v += step) {
      var y = padT + plotH - (v / top) * plotH;
      s.append(svg('line', { x1: padL, x2: W - padR, y1: y, y2: y, class: v === 0 ? 'stats-axis' : 'stats-grid-line' }));
      var t = svg('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', class: 'stats-tick' });
      t.textContent = nf.format(v);
      s.append(t);
    }
    var tip = el('div', 'stats-tip'); tip.hidden = true;
    perDay.forEach(function (p, i) {
      var x = padL + i * slot + (slot - bw) / 2;
      var h = (p.views / top) * plotH;
      var r = Math.min(4, bw / 2, h);
      var yTop = padT + plotH - h;
      if (h > 0) s.append(svg('path', { class: 'stats-bar-mark',
        d: 'M' + x + ',' + (padT + plotH) + 'V' + (yTop + r) + 'q0,-' + r + ' ' + r + ',-' + r + 'h' + (bw - 2 * r) + 'q' + r + ',0 ' + r + ',' + r + 'V' + (padT + plotH) + 'z' }));
      var hit = svg('rect', { x: padL + i * slot, y: padT, width: slot, height: plotH, class: 'stats-hit', tabindex: 0 });
      function show() {
        tip.textContent = niceDate(p.date) + ': ' + nf.format(p.views);
        tip.hidden = false;
        tip.style.left = ((padL + i * slot + slot / 2) / W) * 100 + '%';
        tip.style.top = (yTop / H) * 100 + '%';
      }
      hit.addEventListener('mouseenter', show); hit.addEventListener('focus', show);
      hit.addEventListener('mouseleave', function () { tip.hidden = true; }); hit.addEventListener('blur', function () { tip.hidden = true; });
      s.append(hit);
    });
    [0, Math.floor((n - 1) / 2), n - 1].filter(function (v, i, a) { return a.indexOf(v) === i; }).forEach(function (i) {
      var t = svg('text', { x: padL + i * slot + slot / 2, y: H - 6, class: 'stats-tick',
        'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' });
      t.textContent = new Date(perDay[i].date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
      s.append(t);
    });
    box.append(s, tip);
  }

  login.addEventListener('submit', function (e) {
    e.preventDefault();
    try { sessionStorage.setItem(KEY, login.querySelector('input').value.trim()); } catch (err) {}
    load();
  });
  root.addEventListener('click', function (e) {
    var b = e.target.closest('[data-days]');
    if (b) { days = +b.dataset.days; load(); }
  });
  load();
})();
