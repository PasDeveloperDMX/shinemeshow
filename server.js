const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
app.set('trust proxy', 1);

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  maxPayload: 64 * 1024
});

const PORT = process.env.PORT || 3000;
const DEFAULT_EVENT_CODE = 'SERATA-DEMO';
const DEFAULT_EXPIRY_CODE = 'SCAD-DEMO-01';
const DEFAULT_REGIA_PIN = '1234';

function createDefaultScenes() {
  return {
    sceneA: {
      r: 255,
      g: 20,
      b: 147,
      dimmer: 255,
      strobe: 0,
      mode: 'solid'
    },
    sceneB: {
      r: 0,
      g: 245,
      b: 212,
      dimmer: 255,
      strobe: 0,
      mode: 'pulse'
    }
  };
}

function computeExpiresAtFromEndTime(endTimeStr) {
  const now = new Date();
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(endTimeStr || '').trim());

  if (!match) {
    return now.getTime() + 6 * 3600 * 1000;
  }

  const hours = Math.max(0, Math.min(23, Number(match[1])));
  const minutes = Math.max(0, Math.min(59, Number(match[2])));

  const target = new Date(now);
  target.setHours(hours, minutes, 0, 0);

  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }

  return target.getTime();
}

const events = new Map();

function createOrUpdateEvent({ eventCode, expiryCode, regiaPin, endTime }) {
  const cleanCode = String(eventCode || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);

  const cleanExpiryCode = String(expiryCode || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);

  const cleanPin = String(regiaPin || '').trim().slice(0, 24);

  if (!cleanCode || !cleanPin) {
    return { ok: false, error: 'Inserisci almeno il codice serata e il codice regia.' };
  }

  const existing = events.get(cleanCode);
  const expiresAt = computeExpiresAtFromEndTime(endTime);

  const record = {
    eventCode: cleanCode,
    expiryCode: cleanExpiryCode || (existing ? existing.expiryCode : `SCAD-${cleanCode.slice(0, 10)}`),
    regiaPin: cleanPin,
    endTime: String(endTime || '04:00').trim(),
    expiresAt,
    scenes: existing ? existing.scenes : createDefaultScenes()
  };

  events.set(cleanCode, record);
  return { ok: true, event: record };
}

createOrUpdateEvent({
  eventCode: DEFAULT_EVENT_CODE,
  expiryCode: DEFAULT_EXPIRY_CODE,
  regiaPin: DEFAULT_REGIA_PIN,
  endTime: '04:00'
});

function getPublicEventSummary(ev) {
  return {
    eventCode: ev.eventCode,
    expiryCode: ev.expiryCode,
    endTime: ev.endTime,
    expiresAt: ev.expiresAt,
    expired: Date.now() > ev.expiresAt,
    scenes: ev.scenes
  };
}

app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/ipad', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ipad.html'));
});

app.get('/scene-a', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scene-a.html'));
});

app.get('/scene-b', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scene-b.html'));
});

app.get('/join', (req, res) => {
  const sceneParam = String(req.query.scene || 'a').toLowerCase();
  const targetFile = sceneParam === 'b' ? 'scene-b.html' : 'scene-a.html';
  res.sendFile(path.join(__dirname, 'public', targetFile));
});

function clampByte(val, fallback) {
  if (typeof val !== 'number' || Number.isNaN(val)) return fallback;
  return Math.max(0, Math.min(255, Math.round(val)));
}

function sanitizeScene(incoming, current) {
  const validModes = ['solid', 'pulse'];
  return {
    r: clampByte(incoming.r, current.r),
    g: clampByte(incoming.g, current.g),
    b: clampByte(incoming.b, current.b),
    dimmer: clampByte(incoming.dimmer, current.dimmer),
    strobe: clampByte(incoming.strobe, current.strobe),
    mode: validModes.includes(incoming.mode) ? incoming.mode : current.mode
  };
}

function sendJson(client, payload) {
  if (client && client.readyState === 1) {
    client.send(JSON.stringify(payload));
  }
}

function broadcastEventState(ev) {
  const summary = getPublicEventSummary(ev);
  wss.clients.forEach((client) => {
    if (client.readyState === 1 && client.subscribedEvent === ev.eventCode) {
      sendJson(client, {
        type: 'event_state',
        event: summary
      });
    }
  });
}

function broadcastEventsList() {
  const list = Array.from(events.values()).map((ev) => ({
    eventCode: ev.eventCode,
    expiryCode: ev.expiryCode,
    endTime: ev.endTime,
    expiresAt: ev.expiresAt,
    expired: Date.now() > ev.expiresAt
  }));

  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      sendJson(client, {
        type: 'events_list',
        events: list
      });
    }
  });
}

wss.on('connection', (ws) => {
  ws.subscribedEvent = DEFAULT_EVENT_CODE;

  const defaultEv = events.get(DEFAULT_EVENT_CODE);
  sendJson(ws, {
    type: 'event_state',
    event: getPublicEventSummary(defaultEv)
  });

  broadcastEventsList();

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      if (msg.type === 'subscribe_event') {
        const code = String(msg.eventCode || DEFAULT_EVENT_CODE)
          .trim()
          .toUpperCase();
        const ev = events.get(code);
        if (!ev) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'Serata non trovata. Controlla il QR code o il codice serata.'
          });
          return;
        }
        ws.subscribedEvent = ev.eventCode;
        sendJson(ws, {
          type: 'event_state',
          event: getPublicEventSummary(ev)
        });
        return;
      }

      if (msg.type === 'create_event') {
        const result = createOrUpdateEvent({
          eventCode: msg.eventCode,
          expiryCode: msg.expiryCode,
          regiaPin: msg.regiaPin,
          endTime: msg.endTime
        });

        if (!result.ok) {
          sendJson(ws, { type: 'auth_error', message: result.error });
          return;
        }

        ws.subscribedEvent = result.event.eventCode;
        sendJson(ws, {
          type: 'event_created',
          event: getPublicEventSummary(result.event)
        });
        broadcastEventsList();
        broadcastEventState(result.event);
        return;
      }

      if (msg.type === 'update_end_time') {
        const code = String(msg.eventCode || '').trim().toUpperCase();
        const pin = String(msg.regiaPin || '').trim();
        const ev = events.get(code);

        if (!ev || ev.regiaPin !== pin) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'Codice regia non valido per modificare l’orario di fine.'
          });
          return;
        }

        if (msg.expiryCode) {
          ev.expiryCode = String(msg.expiryCode)
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .slice(0, 24) || ev.expiryCode;
        }

        ev.endTime = String(msg.endTime || ev.endTime).trim();
        ev.expiresAt = computeExpiresAtFromEndTime(ev.endTime);

        broadcastEventsList();
        broadcastEventState(ev);
        sendJson(ws, {
          type: 'event_created',
          event: getPublicEventSummary(ev)
        });
        return;
      }

      if (msg.type === 'end_event_now') {
        const code = String(msg.eventCode || '').trim().toUpperCase();
        const pin = String(msg.regiaPin || '').trim();
        const ev = events.get(code);

        if (!ev || ev.regiaPin !== pin) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'Codice regia non valido per terminare la serata.'
          });
          return;
        }

        ev.expiresAt = Date.now() - 1000;

        broadcastEventsList();
        broadcastEventState(ev);
        sendJson(ws, {
          type: 'event_ended',
          event: getPublicEventSummary(ev)
        });
        return;
      }

      if (msg.type === 'ipad_update') {
        const code = String(msg.eventCode || DEFAULT_EVENT_CODE)
          .trim()
          .toUpperCase();
        const pin = String(msg.pin || '').trim();
        const ev = events.get(code);

        if (!ev) {
          sendJson(ws, { type: 'auth_error', message: 'Serata inesistente.' });
          return;
        }

        if (Date.now() > ev.expiresAt) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'La serata è terminata o scaduta: i comandi sono bloccati.'
          });
          broadcastEventState(ev);
          return;
        }

        if (ev.regiaPin !== pin) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'Codice regia errato per questa serata.'
          });
          return;
        }

        if (msg.data) {
          if (msg.target === 'sceneA') {
            ev.scenes.sceneA = sanitizeScene(msg.data, ev.scenes.sceneA);
          } else if (msg.target === 'sceneB') {
            ev.scenes.sceneB = sanitizeScene(msg.data, ev.scenes.sceneB);
          } else if (msg.target === 'both') {
            ev.scenes.sceneA = sanitizeScene(msg.data, ev.scenes.sceneA);
            ev.scenes.sceneB = sanitizeScene(msg.data, ev.scenes.sceneB);
          }
          broadcastEventState(ev);
        }
      }
    } catch (_) {}
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ShineMe Show attivo su http://localhost:${PORT}`);
  console.log(`Regia iPad: http://localhost:${PORT}/ipad`);
  console.log(`Scena A: http://localhost:${PORT}/scene-a`);
  console.log(`Scena B: http://localhost:${PORT}/scene-b`);
});