const WebSocket = require('ws');
const http = require('http');

const PORT = process.env.PORT || 8080;
const RING_TIMEOUT = 45000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Voice Call Server OK');
});

const wss = new WebSocket.Server({ server, perMessageDeflate: false });

const users = new Map();
const pendingCalls = new Map();
const activeCalls = new Map();

function aberto(ws) {
  return !!ws && ws.readyState === WebSocket.OPEN;
}

function enviar(ws, obj) {
  if (aberto(ws)) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (e) {}
  }
}

function pendenciaValida(p) {
  return !!p && (Date.now() - p.timestamp <= RING_TIMEOUT);
}

function cancelarPendentesDe(origemUid, exceto) {
  const origemWs = users.get(origemUid);
  if (origemWs && origemWs.callingTo && origemWs.callingTo !== exceto) {
    origemWs.callingTo = null;
  }
  for (const [alvo, p] of Array.from(pendingCalls)) {
    if (p.from === origemUid && alvo !== exceto) {
      pendingCalls.delete(alvo);
      const t = users.get(alvo);
      if (t) {
        t.lastCaller = null;
        if (!t.partnerUid) enviar(t, { type: 'hangup' });
      }
    }
  }
}

setInterval(() => {
  const agora = Date.now();
  for (const [alvo, p] of Array.from(pendingCalls)) {
    if (agora - p.timestamp > RING_TIMEOUT) {
      pendingCalls.delete(alvo);
      const t = users.get(alvo);
      if (t) {
        t.lastCaller = null;
        if (!t.partnerUid) enviar(t, { type: 'hangup' });
      }
      const c = users.get(p.from);
      if (c) {
        if (c.callingTo === alvo) c.callingTo = null;
        if (!c.partnerUid) enviar(c, { type: 'hangup' });
      }
    }
  }
}, 5000);

setInterval(() => {
  wss.clients.forEach((c) => {
    if (c.isAlive === false) {
      try { c.terminate(); } catch (e) {}
      return;
    }
    c.isAlive = false;
    try { c.ping(); } catch (e) {}
  });
}, 25000);

wss.on('connection', (ws) => {
  let uid = null;
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    ws.isAlive = true;
    const binario = (typeof isBinary === 'boolean') ? isBinary : (typeof data !== 'string');

    if (!binario) {
      let msg = null;
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'register') {
        uid = String(msg.uid);

        const oldWs = users.get(uid);
        if (oldWs && oldWs !== ws) {
          try {
            oldWs.partnerUid = null;
            oldWs.lastCaller = null;
            oldWs.close(4000, 'replaced');
          } catch (e) {}
        }

        users.set(uid, ws);
        ws.uid = uid;
        ws.partnerUid = null;
        ws.lastCaller = null;
        ws.callingTo = null;
        ws.callingSince = 0;

        if (activeCalls.has(uid)) {
          const partnerUid = activeCalls.get(uid);
          const partnerWs = users.get(partnerUid);
          if (aberto(partnerWs)) {
            ws.partnerUid = partnerUid;
            partnerWs.partnerUid = uid;
            enviar(ws, { type: 'audio_start', peer: partnerUid });
            enviar(partnerWs, { type: 'audio_start', peer: uid });
          } else {
            activeCalls.delete(uid);
            if (partnerUid) activeCalls.delete(partnerUid);
          }
        }

        for (const [alvo, p] of Array.from(pendingCalls)) {
          if (p.from === uid && pendenciaValida(p)) {
            ws.callingTo = alvo;
            ws.callingSince = p.timestamp;
          }
        }

        if (pendingCalls.has(uid)) {
          const pending = pendingCalls.get(uid);
          const caller = users.get(pending.from);
          if (!pendenciaValida(pending) || !aberto(caller)) {
            pendingCalls.delete(uid);
          } else {
            ws.lastCaller = pending.from;
            enviar(ws, { type: 'incoming_call', from: pending.from, to: uid });
          }
        }

        enviar(ws, { type: 'welcome', uid: uid });
        return;
      }

      if (!uid) return;

      if (msg.type === 'call') {
        const alvo = String(msg.to);
        if (!alvo || alvo === uid) return;
        if (ws.partnerUid === alvo) return;

        const existente = pendingCalls.get(alvo);
        const repetida = !!existente && existente.from === uid && pendenciaValida(existente);

        cancelarPendentesDe(uid, alvo);

        const target = users.get(alvo);
        if (!aberto(target)) {
          pendingCalls.delete(alvo);
          ws.callingTo = null;
          enviar(ws, { type: 'user_offline', to: alvo });
          return;
        }

        const timestamp = repetida ? existente.timestamp : Date.now();
        pendingCalls.set(alvo, { from: uid, timestamp: timestamp });
        ws.callingTo = alvo;
        ws.callingSince = timestamp;

        target.lastCaller = uid;
        if (!repetida) enviar(target, { type: 'incoming_call', from: uid, to: alvo });
        return;
      }

      if (msg.type === 'accept') {
        const pend = pendingCalls.get(uid);
        const pendOk = pendenciaValida(pend);

        let callerUid = null;
        if (pendOk) callerUid = pend.from;
        else if (msg.to) callerUid = String(msg.to);
        else if (ws.lastCaller) callerUid = ws.lastCaller;

        if (!callerUid) {
          ws.lastCaller = null;
          pendingCalls.delete(uid);
          enviar(ws, { type: 'no_pending', reason: 'sem_pendencia' });
          return;
        }

        const caller = users.get(callerUid);
        const callerLigando = aberto(caller) && !caller.partnerUid && (
          (pendOk && pend.from === callerUid) ||
          (caller.callingTo === uid && Date.now() - (caller.callingSince || 0) <= RING_TIMEOUT)
        );

        if (callerLigando) {
          caller.partnerUid = uid;
          caller.callingTo = null;
          ws.partnerUid = callerUid;
          ws.lastCaller = null;
          ws.callingTo = null;

          activeCalls.set(uid, callerUid);
          activeCalls.set(callerUid, uid);

          pendingCalls.delete(uid);
          cancelarPendentesDe(callerUid, uid);
          cancelarPendentesDe(uid, null);

          enviar(caller, { type: 'call_accepted', from: uid, to: callerUid });
          enviar(caller, { type: 'audio_start', peer: uid });
          enviar(ws, { type: 'accept_ok', peer: callerUid });
          enviar(ws, { type: 'audio_start', peer: callerUid });
        } else {
          const motivo = aberto(caller) ? 'chamada_cancelada' : 'chamador_offline';
          ws.lastCaller = null;
          pendingCalls.delete(uid);
          enviar(ws, { type: 'no_pending', reason: motivo });
        }
        return;
      }

      if (msg.type === 'reject') {
        const pend = pendingCalls.get(uid);
        const callerUid = pend ? pend.from : (msg.to ? String(msg.to) : ws.lastCaller);
        if (callerUid) {
          const caller = users.get(callerUid);
          if (caller && (caller.callingTo === uid || (pend && pend.from === callerUid))) {
            caller.callingTo = null;
            enviar(caller, { type: 'call_rejected' });
          }
        }
        pendingCalls.delete(uid);
        ws.lastCaller = null;
        return;
      }

      if (msg.type === 'hangup') {
        ws.callingTo = null;

        cancelarPendentesDe(uid, null);

        const recebida = pendingCalls.get(uid);
        if (recebida) {
          pendingCalls.delete(uid);
          const c = users.get(recebida.from);
          if (c && c.callingTo === uid) {
            c.callingTo = null;
            enviar(c, { type: 'hangup' });
          }
        }
        ws.lastCaller = null;

        const parceiro = ws.partnerUid || activeCalls.get(uid);
        if (parceiro) {
          const other = users.get(parceiro);
          if (aberto(other) && (!other.partnerUid || other.partnerUid === uid)) {
            enviar(other, { type: 'hangup' });
            other.partnerUid = null;
            other.lastCaller = null;
            other.callingTo = null;
          }
          activeCalls.delete(uid);
          activeCalls.delete(parceiro);
        }
        ws.partnerUid = null;
        return;
      }

      if (msg.type === 'heartbeat') {
        return;
      }

    } else {
      if (ws.partnerUid) {
        const partner = users.get(ws.partnerUid);
        if (aberto(partner)) {
          partner.send(data, { binary: true });
        }
      }
    }
  });

  ws.on('close', () => {
    if (!uid) return;
    if (users.get(uid) !== ws) return;

    if (ws.partnerUid) {
      const partner = users.get(ws.partnerUid);
      if (aberto(partner)) {
        enviar(partner, { type: 'user_offline' });
        partner.partnerUid = null;
      }
      activeCalls.delete(uid);
      activeCalls.delete(ws.partnerUid);
    }

    users.delete(uid);
  });

  ws.on('error', () => {});
});

server.listen(PORT, () => {
  console.log('Servidor rodando na porta ' + PORT);
});
