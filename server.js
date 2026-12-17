const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let activeShow = null;

function isShowExpired(show) {
  if (!show || !show.endTimeIso) return false;
  return Date.now() >= new Date(show.endTimeIso).getTime();
}

function broadcast(payload) {
  const raw = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(raw);
    }
  });
}

function terminateActiveShow(reason = 'ended') {
  if (!activeShow) return;
  const endedCode = activeShow.showCode;
  activeShow = null;
  broadcast({
    type: 'show_ended',
    reason,
    showCode: endedCode
  });
}

function normalizeLightState(prev = {}, patch = {}) {
  const merged = {
    ...prev,
    ...(typeof patch.blackout === 'boolean' ? { blackout: patch.blackout } : {}),
    ...(typeof patch.color === 'string' ? { color: patch.color } : {}),
    ...(typeof patch.secondaryColor === 'string' ? { secondaryColor: patch.secondaryColor } : {}),
    ...(typeof patch.targetScene === 'string' ? { targetScene: patch.targetScene } : {}),
    ...(typeof patch.brightness === 'number' ? { brightness: Math.max(0, Math.min(100, patch.brightness)) } : {}),
    ...(typeof patch.speed === 'number' ? { speed: Math.max(0, Math.min(100, patch.speed)) } : {}),
    ...(typeof patch.strobeSpeed === 'number' ? { strobeSpeed: Math.max(0, Math.min(100, patch.strobeSpeed)) } : {}),
    ...(typeof patch.white === 'number' ? { white: Math.max(0, Math.min(100, patch.white)) } : {}),
    ...(typeof patch.glow === 'number' ? { glow: Math.max(0, Math.min(100, patch.glow)) } : {}),
    ...(typeof patch.screen === 'string' ? { screen: patch.screen } : {})
  };

  merged.blackout = Boolean(merged.blackout);

  let mode = typeof patch.mode === 'string' ? patch.mode : (merged.mode || 'pulse');

  if (typeof patch.strobeSpeed === 'number') {
    if (patch.strobeSpeed > 0) {
      mode = 'strobe';
      merged.strobeSpeed = Math.max(1, Math.min(100, patch.strobeSpeed));
    } else {
      merged.strobeSpeed = 0;
      if (mode === 'strobe') {
        mode = 'pulse';
      }
    }
  } else if (typeof patch.mode === 'string') {
    if (patch.mode === 'strobe') {
      merged.strobeSpeed = merged.strobeSpeed > 0 ? merged.strobeSpeed : 55;
    } else {
      merged.strobeSpeed = 0;
    }
  } else if (mode !== 'strobe') {
    merged.strobeSpeed = 0;
  }

  merged.mode = mode;
  return merged;
}

setInterval(() => {
  if (activeShow && isShowExpired(activeShow)) {
    terminateActiveShow('time_expired');
  }
}, 2000);

app.get('/', (req, res) => {
  res.redirect('/ipad');
});

app.get('/ipad', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ipad.html'));
});

app.get('/join', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scene-a.html'));
});

app.get('/scene-a', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scene-a.html'));
});

app.get('/scene-b', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scene-b.html'));
});

app.get('/api/show-status', (req, res) => {
  if (activeShow && isShowExpired(activeShow)) {
    terminateActiveShow('time_expired');
  }
  if (!activeShow) {
    return res.json({ active: false });
  }
  return res.json({
    active: true,
    showCode: activeShow.showCode,
    endTimeIso: activeShow.endTimeIso,
    lightState: activeShow.lightState
  });
});

app.post('/api/create-show', (req, res) => {
  const { programmerCode, showCode, endTimeIso } = req.body || {};

  if (!programmerCode || String(programmerCode).trim().length < 3) {
    return res.status(400).json({ error: 'Inserisci un codice programmatore valido (min. 3 caratteri).' });
  }
  if (!showCode || String(showCode).trim().length < 3) {
    return res.status(400).json({ error: 'Inserisci un codice serata valido (min. 3 caratteri).' });
  }
  const endMs = new Date(endTimeIso).getTime();
  if (!endTimeIso || Number.isNaN(endMs) || endMs <= Date.now()) {
    return res.status(400).json({ error: 'Imposta un orario di fine futuro valido.' });
  }

  activeShow = {
    programmerCode: String(programmerCode).trim(),
    showCode: String(showCode).trim().toUpperCase(),
    endTimeIso: new Date(endMs).toISOString(),
    lightState: normalizeLightState({}, {
      screen: 'active',
      blackout: false,
      targetScene: 'all',
      color: '#00E5FF',
      secondaryColor: '#FF4FD8',
      mode: 'pulse',
      brightness: 100,
      speed: 50,
      strobeSpeed: 0,
      white: 0,
      glow: 75
    })
  };

  broadcast({
    type: 'show_started',
    showCode: activeShow.showCode,
    endTimeIso: activeShow.endTimeIso,
    lightState: activeShow.lightState
  });

  return res.json({
    ok: true,
    showCode: activeShow.showCode,
    endTimeIso: activeShow.endTimeIso,
    lightState: activeShow.lightState
  });
});

app.post('/api/update-end-time', (req, res) => {
  if (!activeShow) {
    return res.status(404).json({ error: 'Nessuno show attivo al momento.' });
  }

  const { programmerCode, endTimeIso } = req.body || {};
  if (!programmerCode || String(programmerCode).trim() !== activeShow.programmerCode) {
    return res.status(403).json({ error: 'Codice programmatore non corretto.' });
  }

  const endMs = new Date(endTimeIso).getTime();
  if (!endTimeIso || Number.isNaN(endMs) || endMs <= Date.now()) {
    return res.status(400).json({ error: 'Il nuovo orario di fine deve essere nel futuro.' });
  }

  activeShow.endTimeIso = new Date(endMs).toISOString();
  broadcast({
    type: 'end_time_updated',
    endTimeIso: activeShow.endTimeIso
  });

  return res.json({ ok: true, endTimeIso: activeShow.endTimeIso });
});

app.post('/api/lights', (req, res) => {
  if (!activeShow || isShowExpired(activeShow)) {
    terminateActiveShow('time_expired');
    return res.status(409).json({ error: 'Lo show è terminato.' });
  }

  activeShow.lightState = normalizeLightState(activeShow.lightState, req.body || {});

  broadcast({
    type: 'lights_update',
    lightState: activeShow.lightState
  });

  return res.json({ ok: true, lightState: activeShow.lightState });
});

app.post('/api/end-show', (req, res) => {
  if (!activeShow) {
    return res.json({ ok: true });
  }
  const { programmerCode } = req.body || {};
  if (programmerCode && String(programmerCode).trim() !== activeShow.programmerCode) {
    return res.status(403).json({ error: 'Codice programmatore non corretto per terminare lo show.' });
  }
  terminateActiveShow('manual_end');
  return res.json({ ok: true });
});

wss.on('connection', (ws) => {
  if (activeShow && !isShowExpired(activeShow)) {
    ws.send(JSON.stringify({
      type: 'sync_state',
      showCode: activeShow.showCode,
      endTimeIso: activeShow.endTimeIso,
      lightState: activeShow.lightState
    }));
  } else {
    ws.send(JSON.stringify({ type: 'show_ended', reason: 'no_active_show' }));
  }
});

server.listen(PORT, () => {
  console.log(`ShineMe Show server listening on port ${PORT}`);
});
