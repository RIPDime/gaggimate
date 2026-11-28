import { createContext } from 'preact';
import { parseWarningStates } from '../utils/warnings.js';
import { signal } from '@preact/signals';
import uuidv4 from '../utils/uuid.js';
import { isApp } from '../app/platform.js';
import { machineSocketUrl } from '../app/machines.js';

function randomId() {
  return Math.random()
    .toString(36)
    .replace(/[^a-z]+/g, '')
    .substr(2, 10);
}

// Reconnect policy. The app already drops its sockets whenever it is in the
// background (screen off included, see app/lifecycle.js), so retries only run
// while the app is on screen. A failed attempt against a LAN host is a single
// short TCP handshake, so retrying quickly costs very little; after a while
// without the machine we still slow down, and any resume, network change or tap
// on "Reconnect" retries immediately.
const FAST_RETRY_MS = 1000; // first couple of minutes after losing the machine
const FAST_RETRY_WINDOW_MS = 2 * 60 * 1000;
const SLOW_RETRY_MS = 5000; // machine probably switched off: back off a little
const CONNECT_TIMEOUT_MS = 4000; // an attempt that hasn't opened by now is abandoned
// The machine sends evt:status every 500 ms; silence means the link (or the
// machine's main loop) is stuck. Show it quickly, but only tear the socket down
// after a longer gap so a briefly busy machine isn't flooded with reconnects.
const STALE_SHOW_MS = 2500;
const STALE_RECONNECT_MS = 15000;

// Link health of the primary (dashboard) connection, for the on-screen indicator.
// state: 'connecting' | 'open' | 'waiting' (between attempts) | 'closed' (app in background)
export const connectionHealth = signal({
  state: 'connecting',
  staleMs: 0,
  nextRetryAt: 0,
  disconnectedSince: 0,
});

export default class ApiService {
  socket = null;
  listeners = {};
  reconnectAttempts = 0;
  reconnectTimeout = null;
  connectTimeout = null;
  healthTimer = null;
  lastMessageAt = 0;
  disconnectedSince = 0;

  // socketUrl/state let extra instances watch other machines without touching the dashboard's state.
  constructor({ socketUrl = null, state = machine } = {}) {
    this.socketUrl = socketUrl;
    this.state = state;
    this.health = socketUrl == null ? connectionHealth : null;
    this.closed = false;
    this._onOnline = () => this.reconnectNow();
    this._onVisible = () => {
      if (document.visibilityState === 'visible' && !this._isOpen()) this.reconnectNow();
    };
    window.addEventListener('online', this._onOnline);
    document.addEventListener('visibilitychange', this._onVisible);
    this.connect();
  }

  _isOpen() {
    return this.socket && this.socket.readyState === WebSocket.OPEN;
  }

  _setHealth(patch) {
    if (!this.health) return;
    const cur = this.health.value;
    if (Object.keys(patch).every(k => cur[k] === patch[k])) return;
    this.health.value = { ...cur, ...patch };
  }

  // Disconnects without scheduling reconnects until reopen().
  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimeout);
    clearTimeout(this.connectTimeout);
    this._stopHealthTimer();
    const sock = this.socket;
    this.socket = null;
    sock?.close();
    this._markDisconnected();
    this._setHealth({ state: 'closed', staleMs: 0, nextRetryAt: 0 });
  }

  reopen() {
    this.closed = false;
    this.reconnectNow();
  }

  // Skips any pending wait and tries right away (resume, network change, Reconnect button).
  reconnectNow() {
    if (this.closed) return;
    if (this._isOpen() && Date.now() - this.lastMessageAt < STALE_SHOW_MS) return;
    this.reconnectAttempts = 0;
    this.disconnectedSince = this.disconnectedSince || Date.now();
    this.connect();
  }

  connect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimeout);
    clearTimeout(this.connectTimeout);

    // Detach the previous socket first so its late close/error events can't
    // trigger a second reconnect that would kill the new socket.
    const old = this.socket;
    this.socket = null;
    if (old) old.close();

    const wsProtocol = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    const socketUrl =
      this.socketUrl ?? (isApp ? machineSocketUrl() : `${wsProtocol}${window.location.host}/ws`);
    // In the app there's nothing to connect to until a machine has been set up.
    if (!socketUrl) return;

    let sock;
    try {
      sock = new WebSocket(socketUrl);
    } catch (error) {
      console.error('WebSocket connection error:', error);
      this._scheduleReconnect();
      return;
    }
    this.socket = sock;
    this._setHealth({ state: 'connecting', nextRetryAt: 0 });

    sock.addEventListener('message', event => {
      if (sock === this.socket) this._onMessage(event);
    });
    sock.addEventListener('open', () => {
      if (sock === this.socket) this._onOpen();
    });
    sock.addEventListener('close', () => {
      if (sock === this.socket) this._onClose();
    });
    sock.addEventListener('error', error => {
      if (sock !== this.socket) return;
      console.error('WebSocket error:', error);
      sock.close();
    });

    // Android can sit on a dead TCP handshake for a long time; give up and retry.
    this.connectTimeout = setTimeout(() => {
      if (sock === this.socket && sock.readyState === WebSocket.CONNECTING) {
        console.log('WebSocket connect timed out');
        this.socket = null;
        sock.close();
        this._onClose();
      }
    }, CONNECT_TIMEOUT_MS);
  }

  _onOpen() {
    console.log('WebSocket connected successfully');
    clearTimeout(this.connectTimeout);
    this.reconnectAttempts = 0;
    this.disconnectedSince = 0;
    this.lastMessageAt = Date.now();
    this._startHealthTimer();
    this._setHealth({ state: 'open', staleMs: 0, nextRetryAt: 0, disconnectedSince: 0 });
    this.state.value = {
      ...this.state.value,
      connected: true,
    };
  }

  _markDisconnected() {
    if (!this.state.value.connected) return;
    this.state.value = {
      ...this.state.value,
      connected: false,
      // scan:complete can't arrive on a dead socket, so don't leave the spinner latched.
      scale: { ...machine.value.scale, scanning: false },
    };
  }

  _onClose() {
    console.log('WebSocket connection closed');
    clearTimeout(this.connectTimeout);
    this._stopHealthTimer();
    this.socket = null;
    this._markDisconnected();
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimeout);
    const now = Date.now();
    if (!this.disconnectedSince) this.disconnectedSince = now;
    const delay =
      now - this.disconnectedSince < FAST_RETRY_WINDOW_MS ? FAST_RETRY_MS : SLOW_RETRY_MS;
    this._setHealth({
      state: 'waiting',
      staleMs: 0,
      nextRetryAt: now + delay,
      disconnectedSince: this.disconnectedSince,
    });
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectAttempts++;
      this.connect();
    }, delay);
  }

  _startHealthTimer() {
    this._stopHealthTimer();
    this.healthTimer = setInterval(() => {
      if (!this._isOpen()) return;
      const silence = Date.now() - this.lastMessageAt;
      if (silence >= STALE_RECONNECT_MS) {
        console.log(`No data for ${silence} ms, reconnecting`);
        this.disconnectedSince = Date.now();
        this.connect();
        return;
      }
      // Whole seconds only, so the indicator re-renders at most once a second.
      this._setHealth({
        staleMs: silence >= STALE_SHOW_MS ? Math.floor(silence / 1000) * 1000 : 0,
      });
    }, 500);
  }

  _stopHealthTimer() {
    clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  _onMessage(event) {
    this.lastMessageAt = Date.now();
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return; // Discard malformed messages to avoid crashing the WS handler.
    }
    const listeners = Object.values(this.listeners[message.tp] || {});
    if (message.tp === 'evt:status') {
      this._onStatus(message);
    } else if (message.tp === 'evt:hardware-scale') {
      this._onHardwareScale(message);
    } else if (message.tp.startsWith('evt:scale:')) {
      this._onScaleEvent(message);
    }
    for (const listener of listeners) {
      listener(message);
    }
  }

  send(event) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(event));
    } else {
      throw new Error('WebSocket is not connected');
    }
  }

  // Resolves true once the socket is open, false after timeoutMs.
  waitForOpen(timeoutMs = 8000) {
    const isOpen = () => this.socket && this.socket.readyState === WebSocket.OPEN;
    if (isOpen()) return Promise.resolve(true);
    return new Promise(resolve => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (isOpen() || Date.now() - started >= timeoutMs) {
          clearInterval(timer);
          resolve(isOpen());
        }
      }, 100);
    });
  }

  async request(data = {}) {
    // The app drops the socket while a system screen (file picker, share sheet) covers it,
    // so give a reconnect in progress a moment instead of failing right away.
    if (!(await this.waitForOpen())) {
      throw new Error('WebSocket is not connected');
    }

    const returnType = `res:${data.tp.substring(4)}`;
    const rid = uuidv4();
    const message = { ...data, rid };
    return new Promise((resolve, reject) => {
      let timeoutId;

      // Create a listener for the response with matching rid
      const listenerId = this.on(returnType, response => {
        if (response.rid === rid) {
          // Clean up the listener and cancel the timeout to free the closure.
          clearTimeout(timeoutId);
          this.off(returnType, listenerId);
          resolve(response);
        }
      });

      // Send the request
      this.send(message);

      // Timeout: reject if no matching response arrives within 30 seconds
      timeoutId = setTimeout(() => {
        this.off(returnType, listenerId);
        reject(new Error(`Request ${data.tp} timed out`));
      }, 30000); // 30 second timeout
    });
  }

  on(type, listener) {
    const id = randomId();
    if (!this.listeners[type]) {
      this.listeners[type] = {};
    }
    this.listeners[type][id] = listener;
    return id;
  }

  off(type, id) {
    delete this.listeners[type][id];
  }

  // evt:status frames are partial: fast telemetry every tick, slow state only when it changes
  // (plus a full snapshot on connect and every 10 s). Merge onto the last known status.
  _onStatus(message) {
    const has = key => Object.prototype.hasOwnProperty.call(message, key);
    const status = { ...this.state.value.status };
    const map = (key, name, convert = v => v) => {
      if (has(key)) status[name] = convert(message[key]);
    };
    map('ct', 'currentTemperature');
    map('tt', 'targetTemperature');
    map('cst', 'currentSteamTemperature');
    map('tst', 'targetSteamTemperature');
    map('pr', 'currentPressure');
    map('pt', 'targetPressure');
    map('tw', 'targetWeight', v => v || 0);
    map('fl', 'currentFlow');
    map('tf', 'targetFlow', v => v || 0);
    map('m', 'mode');
    map('p', 'selectedProfile');
    map('puid', 'selectedProfileId');
    map('bt', 'brewTarget', v => !!v);
    map('btd', 'brewTargetDuration', v => v || 0);
    map('bta', 'volumetricAvailable', v => v || false);
    map('gtd', 'grindTargetDuration', v => v || 0);
    map('gtv', 'grindTargetVolume', v => v || 0);
    map('gt', 'grindTarget', v => v || 0);
    map('gact', 'grindActive', v => v || false);
    map('cw', 'currentWeight', v => v || 0);
    map('bc', 'bluetoothConnected', v => v || false);
    map('scaleSource', 'activeScaleSource', v => v || 'inactive');
    map('sbat', 'scaleBattery', v => v ?? null);
    map('process', 'process', v => v || null);
    map('rssi', 'rssi', v => v || 0);
    map('lat', 'lat', v => v || 0);
    map('rtx', 'rtx', v => v || 0);
    map('tof', 'tofDistance', v => v || 0);
    map('pw', 'currentPumpPower', v => v ?? 0);
    map('hp', 'currentBoilerPower', v => v ?? 0);
    map('pkr', 'currentPuckResistance', v => v ?? 0);
    map('pf', 'currentPuckFlow', v => v ?? 0);
    map('cv', 'currentCoffeeVolume', v => v ?? 0);
    map('up', 'update', v => !!v);
    map('warn', 'warnings', parseWarningStates);
    map('sys', 'system', v => ({ state: v?.s ?? 'ready', message: v?.m ?? '', code: v?.c ?? 0 }));
    status.activeTargetWeight = (status.process?.a && status.targetWeight) || 0;
    status.timestamp = new Date();

    const capabilities = { ...this.state.value.capabilities };
    if (has('cd')) capabilities.dimming = message.cd;
    if (has('cp')) capabilities.pressure = message.cp;
    if (has('led')) capabilities.ledControl = message.led;
    if (has('tofc')) capabilities.tof = message.tofc;
    if (has('gp')) capabilities.gearpumpAddon = !!message.gp;
    if (has('db')) capabilities.dualBoiler = message.db;
    if (has('hs')) capabilities.hardwareScale = !!message.hs;
    if (has('sd')) capabilities.sdCard = !!message.sd;

    // Only telemetry frames extend the chart history; state-only frames would duplicate points.
    let history = this.state.value.history;
    if (has('ct')) {
      const historyEntry = { ...status };
      delete historyEntry.process;
      delete historyEntry.warnings;
      history = [...history, historyEntry].slice(-600);
    }

    this.state.value = { ...this.state.value, connected: true, status, capabilities, history };
  }

  _onScaleEvent(message) {
    const now = Date.now();
    switch (message.tp) {
      case 'evt:scale:scan:complete':
        updateScaleState({ scanning: false });
        break;
      case 'evt:scale:connect:error':
        updateScaleState({
          connectError: { address: message.address, reason: message.reason, at: now },
        });
        break;
      case 'evt:scale:connect:success':
        updateScaleState({ connectError: null, disconnected: null });
        break;
      case 'evt:scale:disconnect':
        updateScaleState({
          disconnected: { address: message.address, name: message.name, at: now },
        });
        break;
    }
  }

  _onHardwareScale(message) {
    this.state.value = {
      ...this.state.value,
      status: {
        ...this.state.value.status,
        hardwareScaleCell1Weight: message.c1 ?? 0,
        hardwareScaleCell2Weight: message.c2 ?? 0,
        hardwareScaleCell1Valid: !!message.c1v,
        hardwareScaleCell2Valid: !!message.c2v,
      },
    };
  }
}

export const ApiServiceContext = createContext(null);

// Fresh per-machine state; `machine` is the one the UI renders.
export const createMachineState = () =>
  signal({
    connected: false,
    status: {
      currentTemperature: 0,
      targetTemperature: 0,
      currentSteamTemperature: 0,
      targetSteamTemperature: 0,
      currentFlow: 0,
      targetFlow: 0,
      mode: 0,
      selectedProfile: '',
      selectedProfileId: null,
      brewTargetDuration: 0,
      brewTargetVolume: 0,
      grindTargetDuration: 0,
      grindTargetVolume: 0,
      grindTarget: 0,
      grindActive: false,
      process: null,
      update: false,
      warnings: [],
      system: null,
    },
    capabilities: {
      pressure: false,
      dimming: false,
      dualBoiler: false,
      hardwareScale: false,
      sdCard: false,
    },
    // BLE scale lifecycle from evt:scale:* (GM-257).
    scale: {
      scanning: false,
      connectError: null,
      disconnected: null,
    },
    history: [],
  });

export const machine = createMachineState();

export const updateScaleState = patch => {
  machine.value = { ...machine.value, scale: { ...machine.value.scale, ...patch } };
};

let settingsCache = null;
let settingsData = null;

export const prefetchSettings = () => {
  if (!settingsCache) {
    settingsCache = fetch('/api/settings')
      .then(res => {
        if (!res.ok) {
          throw new Error(`HTTP error! status: ${res.status}`);
        }
        return res.json();
      })
      .then(data => {
        settingsData = data;
        return data;
      })
      .catch(err => {
        settingsCache = null;
        throw err;
      });
  }
  return settingsCache;
};

export const getCachedSettings = () => settingsData;

export const updateSettingsCache = data => {
  settingsData = data;
  settingsCache = Promise.resolve(data);
};

export const invalidateSettingsCache = () => {
  settingsData = null;
  settingsCache = null;
};
