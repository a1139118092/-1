#!/usr/bin/env node
// 椰子水派单 · 单进程（前端 + 同步 + 微信群推送）  0 依赖
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const TOKEN = process.env.APP_TOKEN || 'change-me';
const WECOM_WEBHOOK = process.env.WECOM_WEBHOOK || '';
// 前端页面单独存放在 page.html，避免模板字符串把 \r\n 变成真实字符导致 JS 报错
let PAGE_CACHE = '';
function page() {
  if (!PAGE_CACHE) {
    try { PAGE_CACHE = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8'); }
    catch (e) { PAGE_CACHE = '<h1>page.html 缺失</h1>'; }
  }
  return PAGE_CACHE;
}
const DATA = process.env.DATA_FILE || path.join(process.env.DATA_DIR || __dirname, 'data.json');
let state = { orders: [], riders: [], seq: 1000 };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch (e) {}
let saving = false;
function save() { if (saving) return; saving = true; setTimeout(() => { saving = false; try { fs.writeFileSync(DATA + '.tmp', JSON.stringify(state)); fs.renameSync(DATA + '.tmp', DATA); } catch (e) { console.error('save fail', e.message); } }, 200); }
const clients = new Set();
function broadcast() { for (const c of clients) { try { c.write('data: update\n\n'); } catch (e) {} } }
function merge(incoming) {
  const dels = incoming.dels || {};
  const goneO = new Set(dels.orders || []), goneR = new Set(dels.riders || []);
  if (goneO.size) state.orders = state.orders.filter(o => !goneO.has(o.id));
  if (goneR.size) state.riders = state.riders.filter(r => !goneR.has(r.id));
  const map = new Map(state.orders.map(o => [o.id, o]));
  (incoming.orders || []).forEach(o => { if (!o || !o.id) return; const old = map.get(o.id); if (!old || (o.log || []).length >= (old.log || []).length) { if (old && old.date && !o.date) o.date = old.date; map.set(o.id, o); } });
  state.orders = Array.from(map.values()).sort((a, b) => (b.no || 0) - (a.no || 0));
  const rm = new Map(state.riders.map(r => [r.id, r]));
  (incoming.riders || []).forEach(r => { if (r && r.id && !rm.has(r.id) && !goneR.has(r.id)) rm.set(r.id, r); });
  state.riders = Array.from(rm.values());
  const nos = state.orders.map(o => o.no || 0);
  state.seq = Math.max.apply(null, [state.seq || 1000, incoming.seq || 0].concat(nos));
  save();
}
function sendWecom(text) {
  if (!WECOM_WEBHOOK) return Promise.resolve(false);
  return new Promise(function (resolve) {
    const data = JSON.stringify({ msgtype: 'text', text: { content: text } });
    const u = new URL(WECOM_WEBHOOK);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, function (res) {
      let b = ''; res.on('data', function (c) { b += c; }); res.on('end', function () { resolve(true); });
    });
    req.on('error', function () { resolve(false); });
    req.write(data); req.end();
  });
}
function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj)); }

http.createServer(function (req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p === '/__page') { res.writeHead(200, {'content-type':'text/html; charset=utf-8','cache-control':'no-store'}); return res.end(page()); }
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'x-token,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' }); return res.end(); }
  if (p === '/' || p === '/index.html') {
    try { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page()); }
    catch (e) { res.writeHead(500); res.end('missing public/index.html'); }
    return;
  }
  if (p === '/health') return json(res, 200, { ok: true, orders: state.orders.length });
  if (p.indexOf('/api/') === 0) {
    const tk = u.searchParams.get('t') || req.headers['x-token'];
    if (tk !== TOKEN) return json(res, 401, { error: 'token' });
    // 骑手登录：名字 + 手机号后四位
    if (p === '/api/login' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        let d = {};
        try { d = JSON.parse(body); } catch (e) {}
        const name = String(d.name || '').trim();
        const p4 = String(d.phone4 || '').trim();
        if (!name) return json(res, 400, { error: '填名字' });
        if (!/^\d{4}$/.test(p4)) return json(res, 400, { error: '手机后四位要 4 个数字' });
        const hit = state.riders.find(r => r.name === name);
        if (!hit) return json(res, 401, { error: '名单里没有「' + name + '」，找派单人加你' });
        if (!hit.phone) return json(res, 403, { error: '你的手机号还没登记，找派单人补' });
        if (String(hit.phone).slice(-4) !== p4) return json(res, 401, { error: '手机后四位不对' });
        return json(res, 200, { ok: true, rider: { id: hit.id, name: hit.name } });
      });
      return;
    }
    if (p === '/api/state' && req.method === 'GET') return json(res, 200, state);
    if (p === '/api/state' && req.method === 'POST') {
      let body = '';
      req.on('data', function (c) { body += c; if (body.length > 3e6) req.destroy(); });
      req.on('end', function () { try { merge(JSON.parse(body || '{}')); } catch (e) { return json(res, 400, { error: 'json' }); } broadcast(); json(res, 200, state); });
      return;
    }
    if (p === '/api/push' && req.method === 'POST') {
      let body = '';
      req.on('data', function (c) { body += c; });
      req.on('end', async function () { let o = {}; try { o = JSON.parse(body); } catch (e) {} await sendWecom(o.text || ''); json(res, 200, { ok: true }); });
      return;
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 3000\n\n'); clients.add(res);
      const ka = setInterval(function () { try { res.write(': ka\n\n'); } catch (e) {} }, 25000);
      req.on('close', function () { clearInterval(ka); clients.delete(res); });
      return;
    }
    return json(res, 404, { error: 'no route' });
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, '0.0.0.0', function () { console.log('椰子水派单已启动  PORT=' + PORT + '  token=' + TOKEN + '  webhook=' + (WECOM_WEBHOOK ? 'on' : 'off')); });
