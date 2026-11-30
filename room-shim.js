/* GV-ROOM-SHIM v4
   Online play outside claude.ai. Gives games the same "room" API they use on claude.ai
   (window.claude.use('room') -> room.presence(), room.peers(), room.join(name), room.leave())
   but connects players through PeerJS (free, no account needed).
   One player in each room quietly acts as the "hub" that passes everyone's state around.
   If the hub leaves, someone else takes over automatically.
   Backup: on the Game Vault site, players also swap state through /api/room (a Netlify
   Function), so a match still works when player-to-player links are blocked.
   Failrooms also gets 'user' and 'db' for its Friends list, saved by /api/fr. No personal
   info: just a random id made on this device and the username picked in the game. */
(function () {
  if (window.claude && typeof window.claude.use === 'function') return; // real claude.ai runtime is present
  var SRC = (location.protocol.indexOf('http') === 0 ? ['/lib/peerjs.min.js'] : []).concat(['https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js',
             'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
             'https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js']);
  var libP = null;
  function loadLib() {
    if (window.Peer) return Promise.resolve(true);
    if (libP) return libP;
    libP = new Promise(function (res) {
      var i = 0;
      (function next() {
        if (window.Peer) return res(true);
        if (i >= SRC.length) return res(false);
        var s = document.createElement('script'); s.src = SRC[i++]; s.async = true;
        var t = setTimeout(function () { s.onerror = s.onload = null; next(); }, 8000);
        s.onload = function () { clearTimeout(t); res(!!window.Peer) };
        s.onerror = function () { clearTimeout(t); next(); };
        (document.head || document.documentElement).appendChild(s);
      })();
    });
    return libP;
  }
  function hash(str) { // small stable hash -> hex
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < str.length; i++) { var c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822507); }
    return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16));
  }
  function opts() { var o = { debug: 0, config: { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' }], sdpSemantics: 'unified-plan' } }, x = window.GV_PEER_OPTS; if (x) for (var k in x) o[k] = x[k]; return o; }
  function rid() { return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  function Room(name) {
    this.name = name;
    this.id = rid();            // my player id as the game sees it
    this.mine = {};             // my presence
    this.table = {};            // everyone else's presence, from the hub
    this.hubId = 'gamevault-' + hash('gv2|' + name);
    this.peer = null; this.conn = null; this.isHub = false; this.left = false;
    this.clients = {};          // (hub only) conn.peer -> {conn, id}
    this.hubT = null; this.lostAt = 0; this.started = false; this.dirty = true;
    this.peerCbs = []; this.connCbs = []; this.st = 'connecting'; this.err = '';
    this.rl = { on: location.protocol.indexOf('http') === 0, table: {}, at: 0, busy: false, fails: 0, ok: false, seen: 0 };
  }
  Room.prototype._start = function () {
    if (this.started || this.left) return; this.started = true;
    var self = this; this._tryHub();
    setInterval(function () { self._tick(); }, 60);
  };
  Room.prototype._tryHub = function () {
    var self = this; if (this.left) return;
    this._closePeer();
    var p = new window.Peer(this.hubId, opts()); this.peer = p;
    p.on('open', function () { if (self.peer !== p) return; if (!self.isHub) self.table = {}; self.isHub = true; self.st = 'online'; self.err = ''; self.lostAt = 0; self.dirty = true; self._notifyConn(true); });
    p.on('connection', function (c) {
      if (self.peer !== p) return;
      c.on('open', function () { self.clients[c.peer] = { conn: c, id: null, last: Date.now() }; self.dirty = true; });
      c.on('data', function (d) {
        if (!d || typeof d !== 'object') return;
        var cl = self.clients[c.peer]; if (!cl) cl = self.clients[c.peer] = { conn: c, id: null }; cl.last = Date.now();
        if (d.t === 'p' && typeof d.id === 'string' && d.id.length < 64 && d.p && typeof d.p === 'object') {
          cl.id = d.id; self.table[d.id] = d.p; self.dirty = true;
        }
      });
      var gone = function () { var cl = self.clients[c.peer]; if (cl) { if (cl.id) delete self.table[cl.id]; delete self.clients[c.peer]; self.dirty = true; } };
      c.on('close', gone); c.on('error', gone);
    });
    p.on('error', function (e) {
      if (self.peer !== p) return;
      if (e && e.type === 'unavailable-id') { self._asClient(); return; }
      self.err = (e && e.type) || 'error';
      if (e && (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error' || e.type === 'socket-closed')) { self._retry(); return; }
    });
    p.on('disconnected', function () { if (self.peer === p && !self.left) { try { p.reconnect(); } catch (er) { self._retry(); } } });
  };
  Room.prototype._asClient = function () {
    var self = this; if (this.left) return;
    this._closePeer(); this.isHub = false;
    var p = new window.Peer(opts()); this.peer = p;
    p.on('open', function () {
      if (self.peer !== p) return;
      var c = p.connect(self.hubId, { reliable: true, serialization: 'json' }); self.conn = c;
      var opened = false;
      var to = setTimeout(function () { if (!opened && self.conn === c) { self.err = 'p2p-timeout'; self._retry(); } }, 9000);
      c.on('open', function () { opened = true; clearTimeout(to); self.lostAt = 0; self.st = 'online'; self.err = ''; self.lastHub = Date.now(); self._send(true); self._notifyConn(true); });
      c.on('data', function (d) {
        if (d && d.t === 'all') self.lastHub = Date.now();
        if (d && d.t === 'all' && d.peers && typeof d.peers === 'object') { var t = {}; for (var k in d.peers) if (k !== self.id) t[k] = d.peers[k]; self.table = t; self._notifyPeers(); }
      });
      var lost = function () { if (self.conn === c) { self.conn = null; self._retry(); } };
      c.on('close', lost); c.on('error', lost);
    });
    p.on('error', function (e) {
      if (self.peer !== p) return;
      if (e && e.type === 'peer-unavailable') { self._retry(true); return; } // hub vanished: try to become it
      self.err = (e && e.type) || 'error';
      self._retry();
    });
  };
  Room.prototype._retry = function (fast) {
    var self = this; if (this.left) return;
    if (!this.lostAt) this.lostAt = Date.now();
    if (Date.now() - this.lostAt > 6000) this.st = 'trouble';
    clearTimeout(this.hubT);
    this.hubT = setTimeout(function () { self._tryHub(); }, (fast ? 200 : 700) + Math.random() * 1500);
  };
  Room.prototype._closePeer = function () {
    try { if (this.conn) this.conn.close(); } catch (e) {}
    try { if (this.peer) this.peer.destroy(); } catch (e) {}
    this.conn = null; this.peer = null; this.isHub = false; this.clients = {};
  };
  Room.prototype._send = function (force) {
    if (this.isHub) { this.dirty = true; return; }
    if (this.conn && this.conn.open) { try { this.conn.send({ t: 'p', id: this.id, p: this.mine }); } catch (e) {} }
  };
  Room.prototype._relay = function (now) {   // backup route through the site's /api/room function
    var R = this.rl, self = this; if (!R.on || R.busy >= 2) return;
    if (R.seen && now - R.seen > 8000 && Object.keys(R.table).length) { R.table = {}; this._notifyPeers(); }
    var direct = Object.keys(this.table).length, viaRelay = false;
    for (var k in R.table) if (!(k in this.table)) { viaRelay = true; break; }
    var gap = viaRelay ? 120 : (direct ? 3000 : 1000);   // fast only while someone is reachable just through the backup
    if (R.fails > 3) gap = Math.max(gap, 4000);
    if (now - R.at < gap || (R.busy && !viaRelay)) return;   // up to two requests at once while on the backup, so updates arrive more often
    R.at = now; R.busy++; var q = R.q = (R.q || 0) + 1;
    fetch('/api/room', { method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store',
      body: JSON.stringify({ r: this.name, id: this.id, p: this.mine }) })
      .then(function (r) { if (r.status === 404) R.on = false; return r.ok ? r.json() : null; })
      .then(function (d) {
        R.busy--; if (self.left) return;
        if (d && q < (R.got || 0)) return;   // an older answer that arrived late
        R.got = q;
        if (!d || !d.peers || typeof d.peers !== 'object') { R.fails++; return; }
        var t = {}; for (var k in d.peers) if (k !== self.id && d.peers[k] && typeof d.peers[k] === 'object') t[k] = d.peers[k];
        R.fails = 0; R.ok = true; R.seen = Date.now(); R.table = t; self._notifyPeers();
      }, function () { R.busy--; R.fails++; });
  };
  Room.prototype._tick = function () {
    if (this.left) return;
    this._relay(Date.now());
    // forget other players if we've been cut off from the hub for a while
    if (!this.isHub && this.lostAt && Date.now() - this.lostAt > 4000 && Object.keys(this.table).length) { this.table = {}; this._notifyPeers(); }
    var now = Date.now();
    if (!this.isHub) {
      // heartbeat to the hub, and notice a hub that silently disappeared
      if (this.conn && this.conn.open) {
        if (now - (this.lastBeat || 0) > 1000) { this.lastBeat = now; this._send(true); }
        if (this.lastHub && now - this.lastHub > 3500) { var c0 = this.conn; this.conn = null; try { c0.close(); } catch (e) {} this._retry(true); }
      }
      return;
    }
    for (var cp in this.clients) { var c1 = this.clients[cp]; if (now - (c1.last || 0) > 5000) { if (c1.id) delete this.table[c1.id]; try { c1.conn.close(); } catch (e) {} delete this.clients[cp]; this.dirty = true; } }
    if (now - (this.lastAll || 0) > 1000) this.dirty = true; // keep-alive for clients
    if (!this.dirty) return;
    this.dirty = false; this.lastAll = now;
    var all = {}; for (var k in this.table) all[k] = this.table[k]; all[this.id] = this.mine;
    var msg = { t: 'all', peers: all };
    for (var c in this.clients) { var cl = this.clients[c]; if (cl.conn && cl.conn.open) { try { cl.conn.send(msg); } catch (e) {} } }
    this._notifyPeers();
  };
  Room.prototype._notifyPeers = function () { var l = this.peers(); this.peerCbs.forEach(function (f) { try { f(l); } catch (e) {} }); };
  Room.prototype._notifyConn = function (on) { this.connCbs.forEach(function (f) { try { f(on); } catch (e) {} }); };
  // ---- the API the games use ----
  Room.prototype.presence = function (obj) {
    this._start();
    if (obj && typeof obj === 'object') { for (var k in obj) this.mine[k] = obj[k]; }
    this._send(); return Promise.resolve();
  };
  Room.prototype.peers = function () {
    this._start();
    var out = [{ peer: this.id, kind: 'viewer', sameTab: true, presence: this.mine }];
    for (var k in this.table) if (k !== this.id) out.push({ peer: k, kind: 'viewer', sameTab: false, presence: this.table[k] });
    for (var j in this.rl.table) if (j !== this.id && !(j in this.table)) out.push({ peer: j, kind: 'viewer', sameTab: false, presence: this.rl.table[j] });
    return out;
  };
  // 'connecting' | 'online' | 'trouble'; err says why (e.g. 'network' = cannot reach the server, 'p2p-timeout' = players cannot link up)
  Room.prototype.status = function () { return { state: this.st === 'trouble' && this.rl.ok && this.rl.fails < 3 ? 'online' : this.st, error: this.err, direct: Object.keys(this.table).length > 0, backup: this.rl.ok && this.rl.fails < 3 }; };
  Room.prototype.onPeers = function (cb) { if (typeof cb === 'function') this.peerCbs.push(cb); this._start(); return function () {}; };
  Room.prototype.onConnection = function (cb) { if (typeof cb === 'function') this.connCbs.push(cb); return function () {}; };
  var rooms = [];
  Room.prototype.join = function (name) { var r = new Room(String(name)); rooms.push(r); r._start(); return Promise.resolve(r); };
  Room.prototype.leave = function () {
    if (!this.left && this.started && this.rl.on) { try { fetch('/api/room', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ r: this.name, id: this.id, leave: 1 }) }).catch(function () {}); } catch (e) {} }
    this.left = true; clearTimeout(this.hubT); this._closePeer(); return Promise.resolve(); };

  /* ---- accounts for Failrooms friends (Game Vault site only) ---- */
  function account(what) {
    if (!/^https?:$/.test(location.protocol) || !/failrooms/i.test(location.pathname)) return null;
    var me;
    try {
      me = JSON.parse(localStorage.getItem('gv-account') || 'null');
      if (!me || !/^[a-z0-9]{16,40}$/.test(me.id) || !/^[a-z0-9]{24,80}$/.test(me.key)) {
        var r = function (n) { var a = new Uint8Array(n), o = ''; crypto.getRandomValues(a); for (var i = 0; i < n; i++) o += (a[i] % 36).toString(36); return o; };
        me = { id: r(20), key: r(40) };
        localStorage.setItem('gv-account', JSON.stringify(me));
      }
    } catch (e) { return null; }
    function call(body) {
      body.id = me.id; body.key = me.key;
      return fetch('/api/fr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then(function (res) { if (!res.ok) throw new Error('fr ' + res.status); return res.json(); });
    }
    function snap(id, j) { var d = j && j.data; return { id: id, exists: !!(j && j.exists), data: function () { return d; } }; }
    if (what === 'user') return { id: function () { return Promise.resolve(me.id); } };
    return {
      doc: function (path) {
        path = String(path); var id = path.split('/').pop();
        return {
          id: id,
          get: function () { return call({ op: 'get', path: path }).then(function (j) { return snap(id, j); }); },
          set: function (data) { return call({ op: 'set', path: path, data: data }); }
        };
      },
      collection: function (name) {
        var q = { name: '' };
        var api = {
          where: function (field, op, val) { if (name === 'players' && field === 'nameL' && op === '==') q.name = String(val); return api; },
          limit: function () { return api; },
          get: function () {
            if (name !== 'players' || !q.name) return Promise.resolve({ docs: [] });
            return call({ op: 'find', name: q.name }).then(function (j) {
              return { docs: (j.rows || []).map(function (row) { return { id: row.id, data: function () { return row.v; } }; }) };
            });
          }
        };
        return api;
      }
    };
  }
  var main = null;
  window.claude = {
    gameVaultShim: true,
    use: function (what) {
      if (what === 'user' || what === 'db') return Promise.resolve(account(what));
      if (what !== 'room') return Promise.resolve(null);
      return loadLib().then(function (ok) {
        if (!ok) return null;
        if (!main) main = new Room('main');
        return main;
      });
    }
  };
  window.addEventListener('pagehide', function () { [main].concat(rooms).forEach(function (r) { try { if (r) r.leave(); } catch (e) {} }); });
})();
