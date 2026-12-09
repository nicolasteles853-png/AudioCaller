const WebSocket = require('ws');
const http = require('http');

const PORT = process.env.PORT || 8080;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Voice Call Server OK');
});

const wss = new WebSocket.Server({ server, perMessageDeflate: false });

const users = new Map();
const pendingCalls = new Map();
const activeCalls = new Map();
const RING_TIMEOUT = 45000;

function cancelarPendentesDe(origemUid, exceto) {
  const origemWs = users.get(origemUid);
  if (origemWs && origemWs.callingTo && origemWs.callingTo !== exceto) {
    origemWs.callingTo = null;
  }
  for (const [alvo, p] of pendingCalls) {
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
  for (const [alvo, p] of pendingCalls) {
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

function enviar(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

wss.on('connection', (ws) => {
  let uid = null;

  ws.on('message', (data, isBinary) => {
    const binario = (typeof isBinary === 'boolean') ? isBinary : (typeof data !== 'string');

    if (!binario) {
      let msg = null;
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        return;
      }

      if (msg.type === 'register') {
        uid = String(msg.uid);

        const oldWs = users.get(uid);
        if (oldWs && oldWs !== ws && oldWs.readyState === WebSocket.OPEN) {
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

        if (activeCalls.has(uid)) {
          const partnerUid = activeCalls.get(uid);
          const partnerWs = users.get(partnerUid);
          if (partnerWs && partnerWs.readyState === WebSocket.OPEN) {
            ws.partnerUid = partnerUid;
            partnerWs.partnerUid = uid;
            enviar(ws, { type: 'audio_start', peer: partnerUid });
            enviar(partnerWs, { type: 'audio_start', peer: uid });
          } else {
            activeCalls.delete(uid);
            if (partnerUid) activeCalls.delete(partnerUid);
          }
        }

        if (pendingCalls.has(uid)) {
          const pending = pendingCalls.get(uid);
          if (Date.now() - pending.timestamp > RING_TIMEOUT) {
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
        if (alvo === uid) return;
        if (ws.partnerUid === alvo) return;

        const existente = pendingCalls.get(alvo);
        const repetida = existente && existente.from === uid && (Date.now() - existente.timestamp <= RING_TIMEOUT);

        cancelarPendentesDe(uid, alvo);
        pendingCalls.set(alvo, { from: uid, timestamp: repetida ? existente.timestamp : Date.now() });
        ws.callingTo = alvo;
        ws.callingSince = repetida ? (ws.callingSince || Date.now()) : Date.now();

        const target = users.get(alvo);
        if (target && target.readyState === WebSocket.OPEN) {
          target.lastCaller = uid;
          if (!repetida) enviar(target, { type: 'incoming_call', from: uid, to: alvo });
        } else {
          enviar(ws, { type: 'user_offline', to: alvo });
        }
        return;
      }

      if (msg.type === 'accept') {
        const pend = pendingCalls.get(uid);
        const pendValida = pend && (Date.now() - pend.timestamp <= RING_TIMEOUT);
        const callerUid = msg.to ? String(msg.to) : (pendValida ? pend.from : ws.lastCaller);

        if (!callerUid) {
          ws.lastCaller = null;
          enviar(ws, { type: 'no_pending', reason: 'sem_pendencia' });
          return;
        }

        const caller = users.get(callerUid);
        const callerLigando = caller && caller.readyState === WebSocket.OPEN && (
          (pendValida && pend.from === callerUid) ||
          (caller.callingTo === uid && Date.now() - (caller.callingSince || 0) <= RING_TIMEOUT)
        );

        if (callerLigando) {
          caller.partnerUid = uid;
          caller.callingTo = null;
          ws.partnerUid = callerUid;
          ws.lastCaller = null;

          activeCalls.set(uid, callerUid);
          activeCalls.set(callerUid, uid);

          pendingCalls.delete(uid);
          cancelarPendentesDe(callerUid, uid);

          enviar(caller, { type: 'call_accepted', from: uid, to: callerUid });
          enviar(caller, { type: 'audio_start', peer: uid });
          enviar(ws, { type: 'audio_start', peer: callerUid });
        } else {
          const motivo = (caller && caller.readyState === WebSocket.OPEN) ? 'chamada_cancelada' : 'chamador_offline';
          ws.lastCaller = null;
          pendingCalls.delete(uid);
          enviar(ws, { type: 'no_pending', reason: motivo });
        }
        return;
      }

      if (msg.type === 'reject') {
        const callerUid = msg.to ? String(msg.to) : (ws.lastCaller || (pendingCalls.has(uid) ? pendingCalls.get(uid).from : null));
        if (callerUid) {
          const caller = users.get(callerUid);
          if (caller) {
            caller.callingTo = null;
            enviar(caller, { type: 'call_rejected' });
          }
          pendingCalls.delete(callerUid);
          pendingCalls.delete(uid);
        }
        ws.lastCaller = null;
        return;
      }

      if (msg.type === 'hangup') {
        const outroUid = msg.to ? String(msg.to) : ws.partnerUid;

        ws.callingTo = null;

        if (outroUid) {
          const pendIda = pendingCalls.get(outroUid);
          if (pendIda && pendIda.from === uid) pendingCalls.delete(outroUid);

          const pendVolta = pendingCalls.get(uid);
          if (pendVolta && pendVolta.from === outroUid) pendingCalls.delete(uid);

          const other = users.get(outroUid);
          if (other && other.readyState === WebSocket.OPEN) {
            enviar(other, { type: 'hangup' });
            other.partnerUid = null;
            other.lastCaller = null;
            if (other.callingTo === uid) other.callingTo = null;
          }
          activeCalls.delete(uid);
          activeCalls.delete(outroUid);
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
        if (partner && partner.readyState === WebSocket.OPEN) {
          partner.send(data, { binary: true });
        }
      }
    }
  });

  ws.on('close', () => {
    if (uid) {
      if (ws.partnerUid) {
        const partner = users.get(ws.partnerUid);
        if (partner && partner.readyState === WebSocket.OPEN) {
          enviar(partner, { type: 'user_offline' });
          partner.partnerUid = null;
        }
        activeCalls.delete(uid);
        activeCalls.delete(ws.partnerUid);
      }

      if (users.get(uid) === ws) {
        users.delete(uid);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log('Servidor rodando na porta ' + PORT);
});
