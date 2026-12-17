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
    lightState: {
      screen: 'active',
      targetScene: 'all',
      color: '#00E5FF',
      secondaryColor: '#FF4FD8',
      mode: 'pulse',
      brightness: 100,
      speed: 50,
      strobeSpeed: 55,
      glow: 75
    }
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

  const body = req.body || {};
  activeShow.lightState = {
    ...activeShow.lightState,
    ...(body.color ? { color: body.color } : {}),
    ...(body.secondaryColor ? { secondaryColor: body.secondaryColor } : {}),
    ...(body.mode ? { mode: body.mode } : {}),
    ...(body.targetScene ? { targetScene: body.targetScene } : {}),
    ...(typeof body.brightness === 'number' ? { brightness: body.brightness } : {}),
    ...(typeof body.speed === 'number' ? { speed: body.speed } : {}),
    ...(typeof body.strobeSpeed === 'number' ? { strobeSpeed: body.strobeSpeed } : {}),
    ...(typeof body.glow === 'number' ? { glow: body.glow } : {}),
    ...(body.screen ? { screen: body.screen } : {})
  };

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
