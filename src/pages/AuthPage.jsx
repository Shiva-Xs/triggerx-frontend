import { useState, useRef, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import GrainLayer from '../components/GrainLayer.jsx';
import { BINANCE_REST_HOSTS, BINANCE_REST_TIMEOUT_MS, BINANCE_WS_HOSTS, BINANCE_WS_OPEN_TIMEOUT_MS } from '../utils/binanceHosts.js';
import './AuthPage.css';

const API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/$/, '');
const FULL_API = `${API_BASE}/api/v1/auth`;

const fmtSecs = s => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

async function apiSend(email) {
  const r = await fetch(`${FULL_API}/otp/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
  const d = await r.json();
  if (!r.ok) { const e = new Error(d.message || 'Send failed'); e.status = r.status; e.retryAfter = parseInt(r.headers.get('Retry-After') || '3600', 10); throw e; }
  return d;
}

async function apiVerify(email, otp) {
  const r = await fetch(`${FULL_API}/otp/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, otp }) });
  const d = await r.json();
  if (!r.ok) { const e = new Error(d.message || 'Verify failed'); e.code = d.error; e.attemptsRemaining = d.attemptsRemaining; throw e; }
  return d;
}

function OtpBoxes({ onComplete, disabled, verified, shakeId, submitRef }) {
  const [digits, setDigits] = useState(['', '', '', '', '', '']);
  const [popIdx, setPop]    = useState(-1);
  const refs = useRef([]);

  const progress = digits.filter(Boolean).length;

  useEffect(() => { if (popIdx < 0) return; const t = setTimeout(() => setPop(-1), 220); return () => clearTimeout(t); }, [popIdx]);

  useEffect(() => {
    if (!shakeId) return;
    const boxes = refs.current.filter(Boolean);
    boxes.forEach(b => { b.classList.remove('is-err'); void b.offsetWidth; b.classList.add('is-err'); });
    const t = setTimeout(() => boxes.forEach(b => b.classList.remove('is-err')), 400);
    return () => clearTimeout(t);
  }, [shakeId]);

  const handleChange = (i, e) => {
    const val = e.target.value.replace(/\D/g, '').slice(-1);
    if (!val && e.nativeEvent.inputType === 'deleteContentBackward') {
      const next = [...digits]; next[i] = ''; setDigits(next);
      if (i > 0) refs.current[i - 1]?.focus(); return;
    }
    if (!val) return;
    const next = [...digits]; next[i] = val; setDigits(next); setPop(i);
    if (i < 5) refs.current[i + 1]?.focus();
    if (i === 5 && next.join('').length === 6) setTimeout(() => onComplete(next.join('')), 180);
  };

  const handleKeyDown = (i, e) => {
    if (e.key === 'Backspace') { const n = [...digits]; n[i] = ''; setDigits(n); if (!digits[i] && i > 0) refs.current[i - 1]?.focus(); }
    if (e.key === 'ArrowLeft'  && i > 0) refs.current[i - 1]?.focus();
    if (e.key === 'ArrowRight' && i < 5) refs.current[i + 1]?.focus();
  };

  const handlePaste = e => {
    const p = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (p.length === 6) { setDigits(p.split('')); refs.current[5]?.focus(); setTimeout(() => onComplete(p), 180); }
    e.preventDefault();
  };

  useEffect(() => {
    if (!submitRef) return;
    submitRef.current = () => {
      const code = digits.join('');
      if (code.length === 6 && !disabled && !verified) onComplete(code);
    };
  }, [digits, disabled, verified, onComplete, submitRef]);

  return (
    <>
      <div className="as-otp-row" onPaste={handlePaste}>
        {digits.map((d, i) => (
          <input key={i} ref={el => refs.current[i] = el}
            className={['as-otp-box', d ? 'filled' : '', verified ? 'verified' : '', popIdx === i ? 'digit-pop' : ''].filter(Boolean).join(' ')}
            type="tel" maxLength={2} inputMode="numeric" value={d}
            disabled={disabled || verified}
            onChange={e => handleChange(i, e)}
            onKeyDown={e => handleKeyDown(i, e)}
            autoFocus={i === 0}
          />
        ))}
      </div>
      <div className="as-otp-progress-track">
        <div className="as-otp-progress-fill" style={{ width: `${(progress / 6) * 100}%` }} />
      </div>
    </>
  );
}

/**
 * One point per hour over the last 10 days: 240 hourly closes, the last one being the
 * hour in progress, which live ticks keep moving. The date labels on the x axis and
 * the "1H · 10D" period badge both assume this.
 */
const WINDOW_POINTS = 240;
const BUCKET_MS = 3600000;
const bucketOf = ms => Math.floor(ms / BUCKET_MS) * BUCKET_MS;

/*
 * Hourly history: one klines request, shared and cached.
 *
 * The request starts as soon as this page's code loads, before the chart mounts, and a
 * mount within a minute of a finished request reuses it. The last good answer is kept in
 * localStorage, so a returning visitor sees the chart at once and the fresh answer eases
 * in over it. Rows are [openTime, close].
 */
const HISTORY_CACHE_KEY = 'triggerx_btc_1h';
const HISTORY_REUSE_MS = 60000;
let historyRequest = null, historyRequestAt = 0;

function readCachedHistory() {
  try {
    const rows = JSON.parse(localStorage.getItem(HISTORY_CACHE_KEY));
    // Older than three hours would leave a gap at the right edge; better to wait for fresh.
    if (Array.isArray(rows) && rows.length > 1 && Date.now() - rows[rows.length - 1][0] < 3 * BUCKET_MS) return rows;
  } catch { /* unreadable cache: ignore it */ }
  return null;
}

async function loadHistory() {
  for (const host of BINANCE_REST_HOSTS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), BINANCE_REST_TIMEOUT_MS);
    try {
      const res = await fetch(`${host}/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=${WINDOW_POINTS}`, { signal: ctl.signal });
      if (!res.ok) continue;
      const data = await res.json();
      if (!Array.isArray(data) || data.length < 2) continue;
      const rows = data.map(k => [bucketOf(+k[0]), parseFloat(k[4])]);
      try { localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(rows)); } catch { /* storage full or blocked */ }
      return rows;
    } catch {
      // next host
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('history unavailable');
}

function requestHistory() {
  if (!historyRequest || Date.now() - historyRequestAt > HISTORY_REUSE_MS) {
    historyRequestAt = Date.now();
    historyRequest = loadHistory().catch(err => { historyRequest = null; throw err; });
  }
  return historyRequest;
}

if (typeof window !== 'undefined') requestHistory().catch(() => {});

/** Rounds a raw axis step up to 1, 2, 2.5 or 5 times a power of ten, so the y labels are round prices. */
function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

const fmtUsd = (v, d = 2) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

function LiveChart() {
  const rootRef = useRef(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const $ = a => root.querySelector(`[data-auth="${a}"]`);
    const svgEl = root.querySelector('.as-chart-svg');
    const setText = (el, s) => { if (el && el.textContent !== s) el.textContent = s; };
    const ns = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs) => { const el = document.createElementNS(ns, tag); for (const k in attrs) el.setAttribute(k, attrs[k]); return el; };

    let W = 0, H = 0, PT = 0, PB = 0, PL = 0, PR = 0;
    const cx0 = () => PL, cx1 = () => W - PR, cy0 = () => PT, cy1 = () => H - PB;

    function setDims() {
      W = root.clientWidth; H = root.clientHeight;
      PT = Math.max(160, H * 0.26); PB = Math.max(90, H * 0.15); PL = 40; PR = 76;
      svgEl?.setAttribute('viewBox', `0 0 ${W} ${H}`);
      const cr = $('clip-rect');
      if (cr) {
        // On the first layout pass root has no size yet, so the raw arithmetic
        // yields negative width/height, which the SVG spec rejects (and Chrome
        // logs as an error). Clamp instead of emitting an invalid clip path.
        cr.setAttribute('x', PL);
        cr.setAttribute('y', Math.max(0, PT - 4));
        cr.setAttribute('width', Math.max(0, W - PL - PR + 4));
        cr.setAttribute('height', Math.max(0, H - PT - PB + 8));
      }
      const ph = $('placeholder');
      if (ph) { ph.setAttribute('x', ((cx0() + cx1()) / 2).toFixed(1)); ph.setAttribute('y', ((cy0() + cy1()) / 2).toFixed(1)); }
      gridKey = ''; xKey = '';
      if (!target) drawSkeleton();
    }

    /** The empty frame shown until there is data to scale an axis to: the same lines, no labels. */
    function drawSkeleton() {
      const ge = $('grid-lines');
      if (!ge || !W) return;
      ge.replaceChildren();
      for (let i = 0; i <= 5; i++) {
        const y = (cy0() + (i / 5) * (cy1() - cy0())).toFixed(1), edge = i === 0 || i === 5;
        const ln = mk('line', { x1: cx0(), y1: y, x2: cx1(), y2: y, stroke: edge ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.035)', 'stroke-width': '1' });
        if (!edge) ln.setAttribute('stroke-dasharray', '3,6');
        ge.appendChild(ln);
      }
    }

    let prices = [], timestamps = [], livePrice = 0, displayPrice = 0;
    let openPrice = 0;
    let animRaf = null, wsDelay = 1500, ws = null, prevPrice = 0, hostIdx = 0, reconTimer = null, dead = false;
    let retryTimer = null;

    /**
     * Advances the window one hour at a time, so it keeps meaning "the last 10 days"
     * however long the tab stays open. Ticks inside the current hour update its point;
     * the first tick of a new hour appends one and drops the oldest. Both arrays always
     * change length together.
     *
     * Ticks that arrive before any history only move the price label. There is no
     * stand-in line: the one this replaces filled the whole window with the live price
     * when the klines request failed, so the chart showed a flat line ending in a cliff,
     * on an axis a few dollars tall where every tick looked like a jump.
     */
    function pushPrice(price) {
      if (!prices.length) return;
      if (bucketOf(Date.now()) > timestamps[timestamps.length - 1]) {
        timestamps.push(bucketOf(Date.now())); prices.push(price);
        while (prices.length > WINDOW_POINTS) { prices.shift(); timestamps.shift(); }
      } else {
        prices[prices.length - 1] = price;
      }
    }

    function applyHistory(rows) {
      if (dead) return;
      prices = rows.map(r => r[1]);
      timestamps = rows.map(r => r[0]);
      // A tick that landed before or while the request was out is newer than the last close.
      if (livePrice) pushPrice(livePrice);
      else livePrice = displayPrice = prices[prices.length - 1];
      if (!openPrice) openPrice = prices[0];
      if (!prevPrice) { setText($('price-lbl'), fmtUsd(livePrice)); prevPrice = livePrice; }
      schedule();
    }

    function fetchHistory() {
      requestHistory().then(applyHistory, () => {
        if (dead) return;
        if (!prices.length) setText($('placeholder'), 'Price history unavailable, retrying');
        retryTimer = setTimeout(fetchHistory, 20000);
      });
    }

    /*
     * The y axis. `target` is where the axis should be: the window's range plus a little
     * padding, snapped out to round steps, so it only moves when the price crosses a step
     * and not on every new high or low. `map` is the drawn price-to-height mapping, which
     * eases toward target, so a change of scale slides instead of jumping. `dom` is the
     * price range that mapping currently shows.
     */
    let target = null, dom = null, map = null, gridKey = '', xKey = '', ticks = [];
    let frame = null, lastT = 0;

    function wantedDomain() {
      let lo = Math.min(...prices), hi = Math.max(...prices);
      // A floor on the range, so a quiet stretch is not magnified into a dramatic one.
      const minRange = hi * 0.0005;
      if (hi - lo < minRange) { const mid = (hi + lo) / 2; lo = mid - minRange / 2; hi = mid + minRange / 2; }
      const pad = (hi - lo) * 0.07;
      lo -= pad; hi += pad;
      const step = niceStep((hi - lo) / 5);
      return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
    }

    function updateTarget() {
      const want = wantedDomain();
      // Grow at once when the data needs room; shrink only when it would win back a real
      // share of the height, so a price sitting on a step boundary cannot flap the axis.
      if (!target || want.lo < target.lo || want.hi > target.hi || (want.hi - want.lo) < (target.hi - target.lo) * 0.75) target = want;
    }

    const yOf = p => cy1() - (p * map.s + map.o) * (cy1() - cy0());

    /** Rebuilt only when the step set or the box changes. While the axis eases, only the y positions move. */
    function buildGrid() {
      const ge = $('grid-lines'), ye = $('y-labels');
      ge.replaceChildren(); ye.replaceChildren(); ticks = [];
      const { step } = target;
      const from = Math.floor(Math.min(dom.lo, target.lo) / step), to = Math.ceil(Math.max(dom.hi, target.hi) / step);
      const edgeLo = Math.round(target.lo / step), edgeHi = Math.round(target.hi / step);
      const dp = step < 1 ? Math.min(4, Math.ceil(-Math.log10(step))) : 0;
      for (let n = from; n <= to; n++) {
        const price = n * step, edge = n === edgeLo || n === edgeHi;
        const ln = mk('line', { x1: cx0(), x2: cx1(), stroke: edge ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.035)', 'stroke-width': '1' });
        if (!edge) ln.setAttribute('stroke-dasharray', '3,6');
        const tx = mk('text', { x: (cx1() + 10).toFixed(1), fill: 'rgba(255,255,255,0.2)', 'font-family': 'Geist Mono, monospace', 'font-size': '9', 'letter-spacing': '0.02em' });
        tx.textContent = dp ? price.toFixed(dp) : Math.round(price).toLocaleString('en-US');
        ge.appendChild(ln); ye.appendChild(tx);
        ticks.push({ price, ln, tx, shown: true });
      }
      ge.appendChild(mk('line', { x1: cx0(), y1: cy1(), x2: cx1(), y2: cy1(), stroke: 'rgba(255,255,255,0.06)', 'stroke-width': '1' }));
    }

    function placeGrid() {
      for (const t of ticks) {
        const y = yOf(t.price), show = y >= cy0() - 0.5 && y <= cy1() + 0.5;
        if (show !== t.shown) { t.shown = show; t.ln.style.display = t.tx.style.display = show ? '' : 'none'; }
        if (!show) continue;
        const ys = y.toFixed(1);
        t.ln.setAttribute('y1', ys); t.ln.setAttribute('y2', ys);
        t.tx.setAttribute('y', (y + 3.5).toFixed(1));
      }
    }

    /** One timestamp per point, so an index means the same thing on both axes. Rebuilt once an hour at most. */
    function buildXLabels() {
      const xe = $('x-labels');
      xe.replaceChildren();
      if (timestamps.length !== prices.length || prices.length < 2) return;
      const last = prices.length - 1, cw = cx1() - cx0();
      [...new Set([0, Math.round(last * 0.25), Math.round(last * 0.5), Math.round(last * 0.75), last])].forEach(idx => {
        const x = (cx0() + (idx / last) * cw).toFixed(1), isNow = idx === last;
        const d = new Date(timestamps[idx]);
        xe.appendChild(mk('line', { x1: x, y1: cy1().toFixed(1), x2: x, y2: (cy1() + 5).toFixed(1), stroke: 'rgba(255,255,255,0.1)', 'stroke-width': '1' }));
        const tl = mk('text', { x, y: (cy1() + 18).toFixed(1), fill: isNow ? 'rgba(0,229,160,0.55)' : 'rgba(255,255,255,0.18)', 'font-family': 'Geist Mono, monospace', 'font-size': '9', 'text-anchor': 'middle', 'letter-spacing': '0.07em' });
        tl.textContent = isNow ? 'NOW' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase();
        xe.appendChild(tl);
      });
    }

    function render() {
      const cw = cx1() - cx0(), xs = cw / (prices.length - 1);
      const c = prices.map((p, i) => [cx0() + i * xs, yOf(p)]);
      // Straight segments between hourly closes, as price charts draw them. The curve this
      // replaces left each point flat and turned in the middle, so every move drew as a step.
      let d = `M ${c[0][0].toFixed(1)},${c[0][1].toFixed(1)}`;
      for (let i = 1; i < c.length; i++) d += ` L ${c[i][0].toFixed(1)},${c[i][1].toFixed(1)}`;
      const [lx, ly] = c[c.length - 1];
      $('s-line').setAttribute('d', d);
      $('s-fill').setAttribute('d', `${d} L ${lx.toFixed(1)},${cy1()} L ${cx0()},${cy1()} Z`);
      const dot = $('dot');
      dot.style.transform = `translate(${lx.toFixed(1)}px, ${ly.toFixed(1)}px)`;
      if (!root.classList.contains('has-data')) root.classList.add('has-data');
    }

    /** The only place the chart is drawn: at most once per animation frame, however fast ticks arrive. */
    function tick(now) {
      frame = null;
      if (!W || prices.length < 2) { lastT = 0; return; }
      updateTarget();
      const dt = lastT ? Math.min(now - lastT, 100) : 16;
      lastT = now;
      // What eases is the price-to-height mapping itself (scale and offset), so every
      // point slides straight to where the new axis puts it, in step with the others.
      const ts = 1 / (target.hi - target.lo), to = -target.lo * ts;
      if (!map) map = { s: ts, o: to };
      const k = 1 - Math.exp(-dt / 140);
      map.s += (ts - map.s) * k; map.o += (to - map.o) * k;
      const settled = Math.abs(map.s - ts) < ts * 0.0005 && Math.abs(map.o - to) < 0.0005;
      if (settled) { map.s = ts; map.o = to; }
      dom = { lo: -map.o / map.s, hi: (1 - map.o) / map.s };

      const gk = `${target.lo}|${target.hi}|${W}|${H}`;
      if (gk !== gridKey) { gridKey = gk; buildGrid(); }
      placeGrid();
      const xk = `${timestamps[0]}|${timestamps.length}|${W}|${H}`;
      if (xk !== xKey) { xKey = xk; buildXLabels(); }
      render();

      if (settled) lastT = 0; else schedule();
    }
    function schedule() { if (!frame && !dead) frame = requestAnimationFrame(tick); }

    function animPrice(target) {
      const el = $('price-lbl'); if (!el) return;
      if (animRaf) cancelAnimationFrame(animRaf);
      const start = displayPrice || target, t0 = performance.now(), dur = 260;
      function step(now) {
        const t = Math.min((now - t0) / dur, 1), ease = 1 - Math.pow(1 - t, 3);
        displayPrice = start + (target - start) * ease;
        el.textContent = fmtUsd(t < 1 ? displayPrice : target);
        if (t < 1) animRaf = requestAnimationFrame(step); else { animRaf = null; displayPrice = target; }
      }
      animRaf = requestAnimationFrame(step);
    }

    function onPrice(price) {
      if (Math.abs(price - prevPrice) > 0.01) animPrice(price);
      const moved = price !== livePrice;
      livePrice = price;
      pushPrice(price);
      const ref = openPrice || prices[0] || price, diff = price - ref, pct = ((diff / ref) * 100).toFixed(2);
      const ce = $('chg-lbl');
      if (ce) { setText(ce, `${diff >= 0 ? '▲' : '▼'} ${Math.abs(pct)}%`); const cls = `as-r-chg ${diff >= 0 ? 'up' : 'dn'}`; if (ce.className !== cls) ce.className = cls; }
      prevPrice = price;
      if (moved) schedule();
    }

    function setWs(state) {
      const el = $('ws-status'), lbl = $('ws-label'), dot = $('ws-dot');
      if (el) el.className = 'as-ws-status ' + state;
      if (lbl) lbl.textContent = { live: 'Connected', connecting: 'Connecting', error: 'Reconnecting' }[state] || state;
      if (dot) dot.className = 'as-ws-dot';
    }

    function connect() {
      if (dead) return;
      setWs('connecting');
      try { ws = new WebSocket(`${BINANCE_WS_HOSTS[hostIdx]}/ws/btcusdt@aggTrade/btcusdt@miniTicker`); } catch (_) { schedRecon(); return; }
      const sock = ws;
      let opened = false;
      // A sinkholed host never answers, so onclose would not fire for minutes. Give
      // up on it here and schedRecon moves on to the next host.
      const openTimer = setTimeout(() => { if (!opened && sock.readyState === WebSocket.CONNECTING) sock.close(); }, BINANCE_WS_OPEN_TIMEOUT_MS);
      ws.onopen  = () => { opened = true; clearTimeout(openTimer); wsDelay = 1500; setWs('live'); };
      ws.onmessage = ({ data }) => {
        try {
          const msg = JSON.parse(data);
          if (msg.e === 'aggTrade') { onPrice(parseFloat(msg.p)); }
          else if (msg.e === '24hrMiniTicker') {
            const h = parseFloat(msg.h), l = parseFloat(msg.l), v = parseFloat(msg.q) / 1e9;
            setText($('stat-high'), '$' + h.toLocaleString('en-US', { maximumFractionDigits: 0 }));
            setText($('stat-low'), '$' + l.toLocaleString('en-US', { maximumFractionDigits: 0 }));
            setText($('stat-vol'), '$' + v.toFixed(2) + 'B');
            // The 24h open, refreshed as it rolls, so the percentage next to the price
            // means the same thing as the 24H high and low printed beside it.
            const o = parseFloat(msg.o); if (o > 0) openPrice = o;
          }
        } catch (_) {}
      };
      ws.onerror = () => setWs('error');
      ws.onclose = () => {
        clearTimeout(openTimer);
        // Only a host that never opened is rotated out; one that dropped after working is kept.
        if (!opened) hostIdx = (hostIdx + 1) % BINANCE_WS_HOSTS.length;
        setWs('error'); schedRecon();
      };
    }
    function schedRecon() {
      if (dead) return;
      reconTimer = setTimeout(() => { wsDelay = Math.min(wsDelay * 1.5, 30000); connect(); }, wsDelay);
    }

    setDims();
    const cached = readCachedHistory();
    if (cached) applyHistory(cached);
    fetchHistory(); connect();
    const ro = window.ResizeObserver ? new ResizeObserver(() => { setDims(); schedule(); }) : null;
    ro?.observe(root);

    return () => {
      dead = true;
      ro?.disconnect();
      clearTimeout(reconTimer); clearTimeout(retryTimer);
      if (ws) { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close(); }
      if (animRaf) cancelAnimationFrame(animRaf);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div className="as-chart-full" ref={rootRef}>
      <svg className="as-chart-svg" preserveAspectRatio="none">
        <defs>
          <linearGradient id="as-sfill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor="rgba(92,143,255,0.22)" />
            <stop offset="100%" stopColor="rgba(79,91,213,0)"     />
          </linearGradient>
          <linearGradient id="as-sline" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%"   stopColor="rgba(41,121,255,0.35)" />
            <stop offset="50%"  stopColor="rgba(79,91,213,0.85)"  />
            <stop offset="100%" stopColor="rgba(92,143,255,1.0)"  />
          </linearGradient>
          <clipPath id="as-chart-clip"><rect data-auth="clip-rect" /></clipPath>
        </defs>
        <g data-auth="grid-lines" /><g data-auth="y-labels" /><g data-auth="x-labels" />
        <text data-auth="placeholder" className="as-chart-placeholder" textAnchor="middle">Loading the last 10 days</text>
        <g className="as-chart-plot" clipPath="url(#as-chart-clip)">
          <path data-auth="s-fill" fill="url(#as-sfill)" />
          <path data-auth="s-line" fill="none" stroke="url(#as-sline)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </g>
      </svg>
      {/* The live dot sits outside the SVG on purpose. As SVG <animate> it made the
          browser repaint the whole chart every frame; here its pulse is a transform
          and opacity animation, which the compositor runs on its own. */}
      <div className="as-chart-dot" data-auth="dot" aria-hidden="true">
        <span className="as-chart-dot-ring" />
        <span className="as-chart-dot-core" />
      </div>

      <div className="as-chart-infobar">
        <div className="as-cib-left">
          <div className="as-cib-eyebrow">
            <span className="as-r-pair">Bitcoin</span>
            <span className="as-r-pair-sub">· USDT</span>
            <span className="as-ws-status" data-auth="ws-status">
              <span className="as-ws-dot" data-auth="ws-dot" />
              <span data-auth="ws-label">Connecting</span>
            </span>
          </div>
          <div className="as-cib-price-row">
            <div className="as-r-price" data-auth="price-lbl">···</div>
            <div className="as-r-chg" data-auth="chg-lbl"></div>
          </div>
        </div>
        <div className="as-cib-stats">
          {[['24h High','stat-high'],['24h Low','stat-low'],['Volume','stat-vol']].map(([label, attr]) => (
            <div key={label} className="as-cib-stat">
              <span className="as-r-stat-label">{label}</span>
              <span className="as-r-stat-val" data-auth={attr}>···</span>
            </div>
          ))}
          <div className="as-cib-stat">
            <span className="as-r-stat-label">Period</span>
            <span className="as-r-stat-val" style={{color:'rgba(79,91,213,0.7)'}}>1H · 10D</span>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function AuthPage() {
  const navigate = useNavigate();

  useEffect(() => {
    let meta = document.querySelector('meta[name="robots"]');
    let created = false;
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'robots';
      document.head.appendChild(meta);
      created = true;
    }
    const prevContent = meta.getAttribute('content');
    meta.setAttribute('content', 'noindex, nofollow');
    return () => {
      if (created) meta.remove();
      else if (prevContent) meta.setAttribute('content', prevContent);
      else meta.setAttribute('content', 'index, follow');
    };
  }, []);

  useEffect(() => {
    if (localStorage.getItem('triggerx_token')) navigate('/dashboard', { replace: true });
  }, [navigate]);

  const [phase,       setPhase]       = useState('email');
  const [email,       setEmail]       = useState('');
  const [emailWrapErr,setEmailWrapErr] = useState(false);
  const [emailMsg,    setEmailMsg]     = useState('');
  const [otpMsg,      setOtpMsg]       = useState('');
  const [otpMsgType,  setOtpMsgType]   = useState('');
  const [expiresIn,   setExpiresIn]    = useState(600);
  const [resendSecs,  setResendSecs]   = useState(30);
  const [resendAvail, setResendAvail]  = useState(false);
  const [verifyLoading,setVerifyLoading] = useState(false);
  const [otpVerified, setOtpVerified]  = useState(false);
  const [shakeId,     setShakeId]      = useState(0);
  const [btnText,     setBtnText]      = useState('Get Started · it\'s free');
  const [btnOk,       setBtnOk]        = useState(false);
  const [tcAccepted,      setTcAccepted]      = useState(false);
  const [tcModalOpen,     setTcModalOpen]     = useState(false);
  const [privacyModalOpen, setPrivacyModalOpen] = useState(false);

  const emailRef     = useRef(null);
  const otpSubmitRef = useRef(null);
  const [resendKey,     setResendKey]     = useState(0);
  const [resendLoading, setResendLoading] = useState(false);

  useEffect(() => {
    if (phase !== 'otp') return;
    const id = setInterval(() => setExpiresIn(s => Math.max(0, s - 1)), 1000);
    return () => clearInterval(id);
  }, [phase]);

  useEffect(() => {
    if (phase !== 'otp') return;
    setResendSecs(30); setResendAvail(false);
    const id = setInterval(() => setResendSecs(s => { if (s <= 1) { setResendAvail(true); clearInterval(id); return 0; } return s - 1; }), 1000);
    return () => clearInterval(id);
  }, [phase, resendKey]);

  useEffect(() => { const t = setTimeout(() => emailRef.current?.focus(), 300); return () => clearTimeout(t); }, []);

  const handleSend = useCallback(async () => {
    if (!tcAccepted) {
      setEmailMsg('✗  Please accept the Terms of Service to continue.'); return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setEmailWrapErr(true); setEmailMsg('✗  Please enter a valid email address.'); return;
    }
    setEmailMsg(''); setEmailWrapErr(false);
    setPhase('otp');
    apiSend(email).then(data => {
      setExpiresIn(data.expiresInSeconds || 600);
    }).catch(err => {
      if (err.status === 429) setOtpMsg(`✗  Too many requests. Try again in ${fmtSecs(err.retryAfter)}.`);
      else setOtpMsg('✗  Couldn\'t send the code. Please try again.');
      setOtpMsgType('err');
    });
  }, [email, tcAccepted]);

  const handleVerify = useCallback(async (otp) => {
    setVerifyLoading(true); setOtpMsg('');
    try {
      const data = await apiVerify(email, otp);
      localStorage.setItem('triggerx_token', data.token);
      localStorage.setItem('triggerx_user', JSON.stringify({ id: data.userId, email: data.email }));
      setOtpVerified(true); setBtnOk(true); setBtnText('✓ Access Granted. Opening Dashboard');
      setTimeout(() => navigate('/dashboard'), 520);
    } catch (err) {
      setShakeId(id => id + 1);
      const rem = err.attemptsRemaining;
      if (err.code === 'INVALID_OTP')          setOtpMsg(rem != null ? `✗  Wrong code. ${rem} attempt${rem === 1 ? '' : 's'} left.` : '✗  Wrong or expired code.');
      else if (err.code === 'OTP_EXPIRED')     setOtpMsg('✗  Code expired. Request a new one.');
      else if (err.code === 'MAX_ATTEMPTS_REACHED') setOtpMsg('✗  Too many attempts. Request a new code.');
      else setOtpMsg('✗  Verification failed. Please try again.');
    } finally { setVerifyLoading(false); }
  }, [email, navigate]);

  const handleResend = useCallback(async () => {
    setOtpMsg(''); setResendAvail(false); setResendLoading(true);
    try {
      const data = await apiSend(email);
      setExpiresIn(data.expiresInSeconds || 600);
      setOtpMsg('✓  New code sent.'); setOtpMsgType('ok');
      setResendKey(k => k + 1);
      setTimeout(() => { setOtpMsg(''); setOtpMsgType(''); }, 3000);
    } catch {
      setOtpMsg('✗  Couldn\'t resend. Please try again.'); setOtpMsgType('err');
      setResendAvail(true);
    } finally {
      setResendLoading(false);
    }
  }, [email]);

  const goBack = () => { setPhase('email'); setOtpMsg(''); setOtpMsgType(''); setShakeId(0); };

  return (
    <main className="auth-split">
      <GrainLayer zIndex={5} />

      <div className="as-left">
        <div className="as-left-grid" />

        <div className="as-nav-row">
          <button className="as-home-btn" onClick={() => navigate('/')}>← HOME</button>
          <div className="as-wordmark">TRIGGER<span className="x">X</span></div>
        </div>

        <div className="as-spacer-top" />

        <div className="as-hero">
          <h1>PRICE ALERTS,<br /><span className="accent">INSTANTLY</span></h1>
        </div>

        <div className="as-form-divider" />

        <div className="as-steps-wrap">

          <div className={`as-step ${phase === 'email' ? 'active' : ''}`}>
            <div className="as-section-label">Identify Yourself</div>
            <p className="as-auth-hint">This is where your <strong>price alerts land</strong>.<br/>We'll send a one-time code to verify it's yours.</p>
            <div className={`as-email-wrap ${emailWrapErr ? 'is-err' : ''}`}>
              <span className="as-input-prefix">_</span>
              <input
                ref={emailRef} type="email" placeholder="enter your email"
                value={email} autoComplete="email"
                onChange={e => { setEmail(e.target.value); setEmailWrapErr(false); setEmailMsg(''); }}
                onKeyDown={e => e.key === 'Enter' && handleSend()}
              />
            </div>
            {emailMsg && <div className="as-msg err">{emailMsg}</div>}
            <div className="as-tc-row">
              <button
                type="button"
                className={`as-tc-checkbox ${tcAccepted ? 'checked' : ''}`}
                onClick={() => setTcAccepted(v => !v)}
                aria-label="Accept Terms of Service"
              >
                {tcAccepted && (
                  <svg width="9" height="7" viewBox="0 0 9 7" fill="none">
                    <path d="M1 3.5L3.5 6L8 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                )}
              </button>
              <span className="as-tc-label">
                I agree to the{' '}
                <button type="button" className="as-tc-link" onClick={() => setTcModalOpen(true)}>Terms of Service</button>
                {' '}and{' '}
                <button type="button" className="as-tc-link" onClick={() => setPrivacyModalOpen(true)}>Privacy Policy</button>
              </span>
            </div>
            <button
              className="as-btn"
              onClick={handleSend}
              disabled={!tcAccepted}
            >{btnText}</button>
            <p className="as-no-pass">No password. Just a 6-digit code.</p>
          </div>

          <div className={`as-step ${phase === 'otp' ? 'active' : ''}`}>
            <div className="as-section-label">Enter Access Code</div>
            <div className="as-otp-header">
              <span className="as-field-label">Verification code</span>
              <span className="as-otp-sent-to">→ <strong>{email}</strong></span>
            </div>
            <OtpBoxes onComplete={handleVerify} disabled={verifyLoading} verified={otpVerified} shakeId={shakeId} submitRef={otpSubmitRef} />
            <div className={`as-msg ${otpMsgType}`}>{otpMsg}</div>
            <button
              className={`as-btn ${verifyLoading ? 'loading' : ''} ${btnOk ? 'ok' : ''}`}
              disabled={verifyLoading || otpVerified}
              onClick={() => otpSubmitRef.current?.()}
            >{btnOk ? btnText : 'Verify OTP'}</button>
            <div className="as-countdown-row" style={{ marginTop: '12px' }}>
              <span className="as-countdown-txt">Expires <span>{fmtSecs(expiresIn)}</span></span>
              {resendAvail
                ? <button className="as-resend-btn" onClick={handleResend} disabled={resendLoading}>{resendLoading ? 'Sending…' : 'Resend'}</button>
                : <span className="as-resend-wait">Resend in {resendSecs}s</span>
              }
            </div>
            <div className="as-back-row"><button onClick={goBack}>← Wrong email</button></div>
          </div>

        </div>

        <div className="as-spacer-bot" />

        <div className="as-left-footer">
          <div className="as-trust-item">
            <svg width="10" height="12" viewBox="0 0 10 12" fill="none"><rect x="1" y="5" width="8" height="6.5" rx="1" stroke="currentColor" strokeWidth="1.2"/><path d="M3 5V3.4a2 2 0 0 1 4 0V5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
            SSL Secured
          </div>
          <div className="as-trust-item">
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none"><circle cx="5.5" cy="5.5" r="4.5" stroke="currentColor" strokeWidth="1.2"/><path d="M3.5 5.5l1.5 1.5 2.5-2.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            No Spam
          </div>
          <div className="as-trust-item">
            <svg width="10" height="11" viewBox="0 0 10 11" fill="none"><path d="M5 1l1.2 2.8h3l-2.4 1.7.9 2.8L5 6.8 2.3 8.3l.9-2.8L.8 3.8h3z" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round"/></svg>
            Free Forever
          </div>
        </div>
      </div>

      {privacyModalOpen && (
        <div className="as-tc-modal-overlay" onClick={e => { if (e.target === e.currentTarget) setPrivacyModalOpen(false); }}>
          <div className="as-tc-modal">
            <div className="as-tc-modal-header">
              <span className="as-tc-modal-title">Privacy Policy</span>
              <button className="as-tc-modal-close" onClick={() => setPrivacyModalOpen(false)}>&#x2715;</button>
            </div>
            <div className="as-tc-modal-body">
              <p className="as-tc-section-label">1. What We Collect</p>
              <p>We collect only your email address. It is used exclusively to send one-time sign-in codes and price alert notifications. We collect nothing else: no name, no payment information, no device fingerprint, no browsing data.</p>

              <p className="as-tc-section-label">2. How We Use It</p>
              <p>Your email is used for two purposes only: (a) sending a 6-digit OTP when you sign in, and (b) delivering alert emails when your configured price conditions are met.</p>

              <p className="as-tc-section-label">3. What We Do Not Do</p>
              <p>We do not sell, rent, share, or transfer your email address to any third party. We do not send marketing emails, newsletters, or promotional messages. We do not run analytics or tracking scripts. There are no ads on TriggerX.</p>

              <p className="as-tc-section-label">4. Telegram Integration</p>
              <p>Connecting Telegram is entirely optional. If you choose to link your account, your Telegram user ID is stored to route alert messages to your chat. You can unlink Telegram at any time from the dashboard.</p>

              <p className="as-tc-section-label">5. Data Storage</p>
              <p>Your email address and alert configurations are stored in a secured PostgreSQL database hosted on Azure. We use encrypted connections and apply standard access controls to protect your data.</p>

              <p className="as-tc-section-label">6. Browser Storage</p>
              <p>TriggerX stores your JWT session token in your browser&apos;s <code>localStorage</code> only. We use no cookies and no third-party tracking scripts.</p>

              <p className="as-tc-section-label">7. Retention</p>
              <p>Your data is retained for as long as your account is active. To request deletion, email us below. We will process the request within 7 days.</p>

              <p className="as-tc-section-label">8. Contact</p>
              <p>Questions or deletion requests: <a href="mailto:triggerx.notify@gmail.com">triggerx.notify@gmail.com</a></p>
            </div>
            <div className="as-tc-modal-footer">
              <button className="as-tc-agree-btn" onClick={() => setPrivacyModalOpen(false)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {tcModalOpen && (
        <div className="as-tc-modal-overlay" onClick={e => { if (e.target === e.currentTarget) setTcModalOpen(false); }}>
          <div className="as-tc-modal">
            <div className="as-tc-modal-header">
              <span className="as-tc-modal-title">Terms of Service</span>
              <button className="as-tc-modal-close" onClick={() => setTcModalOpen(false)}>&#x2715;</button>
            </div>
            <div className="as-tc-modal-body">
              <p className="as-tc-section-label">1. Acceptance of Terms</p>
              <p>By using TriggerX, you agree to these Terms. If you do not agree, you must not use the Service.</p>

              <p className="as-tc-section-label">2. Description of Service</p>
              <p>TriggerX provides real-time cryptocurrency price alerts. Prices are sourced from the Binance Spot API. This is a notification service only, not a financial platform.</p>

              <p className="as-tc-section-label">3. No Financial Advice</p>
              <p>Nothing on TriggerX constitutes financial advice, investment advice, or a recommendation to buy or sell any asset. You are solely responsible for your own trading decisions. Cryptocurrency markets are highly volatile and involve significant risk.</p>

              <p className="as-tc-section-label">4. Alert Delivery</p>
              <p>We make reasonable efforts to deliver alerts when conditions are met. We do not guarantee that alerts will be delivered instantly or at all. Alert delivery may be affected by network outages, data delays, or rapid price movements.</p>

              <p className="as-tc-section-label">5. Eligibility</p>
              <p>You must be at least 18 years of age to use TriggerX.</p>

              <p className="as-tc-section-label">6. Acceptable Use</p>
              <p>You agree not to reverse-engineer, scrape, or abuse the TriggerX API, interfere with the Service, or use it for any unlawful purpose.</p>

              <p className="as-tc-section-label">7. Limitation of Liability</p>
              <p>TriggerX and its operators shall not be liable for any indirect, incidental, or consequential damages arising from your use of the Service. Our total liability shall not exceed $10 USD.</p>

              <p className="as-tc-section-label">8. Governing Law</p>
              <p>These Terms are governed by the laws of India. Any disputes shall be subject to the jurisdiction of courts in India.</p>

              <p className="as-tc-section-label">9. Contact</p>
              <p>Questions? Email us at <a href="mailto:triggerx.notify@gmail.com">triggerx.notify@gmail.com</a></p>
            </div>
            <div className="as-tc-modal-footer">
              <button
                className="as-tc-agree-btn"
                onClick={() => { setTcAccepted(true); setTcModalOpen(false); setEmailMsg(''); }}
              >I Agree</button>
            </div>
          </div>
        </div>
      )}

      <div className="as-right">
        <div className="as-edge-fade" />
        <LiveChart />
      </div>

    </main>
  );
}
