/**
 * Self-contained browser SDK injected into uploaded HTML/ZIP bundles and
 * served at https://activities.nebron.live/sdk/nebron-activity.js for
 * self-hosted external games.
 *
 * All sensitive state stays in the Nebron host window (app.nebron.live).
 * Communication uses a typed window.postMessage bridge scoped by the
 * launch ticket passed in the URL hash fragment (#nebron_ticket=...).
 */
export function buildActivitySdkScript(): string {
  return `(function () {
  if (window.Nebron && window.Nebron.__initialized) return;

  var hashParams = new URLSearchParams((window.location.hash || '').replace(/^#/, ''));
  var searchParams = new URLSearchParams(window.location.search || '');
  var ticket = hashParams.get('nebron_ticket') || searchParams.get('nebron_ticket') || '';
  var seq = 0;
  var pending = new Map();
  var listeners = {
    state: new Set(),
    players: new Set(),
    theme: new Set(),
    close: new Set(),
  };

  var state = {
    ready: false,
    user: null,
    context: null,
    players: [],
    gameState: null,
  };

  var readyResolve;
  var readyReject;
  var readyPromise = new Promise(function (resolve, reject) {
    readyResolve = resolve;
    readyReject = reject;
  });

  function emit(channel, payload) {
    var set = listeners[channel];
    if (!set) return;
    set.forEach(function (fn) {
      try {
        fn(payload);
      } catch (err) {
        console.error('[Nebron SDK listener error]', err);
      }
    });
  }

  function callHost(method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!window.parent || window.parent === window) {
        reject(new Error('Nebron SDK must run inside a Nebron Activity frame'));
        return;
      }
      var id = 'nb_' + (++seq) + '_' + Date.now();
      var timer = setTimeout(function () {
        pending.delete(id);
        reject(new Error('Nebron bridge timeout for ' + method));
      }, timeoutMs || 10000);

      pending.set(id, {
        resolve: function (val) {
          clearTimeout(timer);
          resolve(val);
        },
        reject: function (err) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err || 'Bridge error')));
        },
      });

      window.parent.postMessage(
        {
          __nebronActivity: true,
          direction: 'to-host',
          id: id,
          ticket: ticket,
          method: method,
          params: params || {},
        },
        '*'
      );
    });
  }

  window.addEventListener('message', function (event) {
    var msg = event && event.data;
    if (!msg || msg.__nebronActivity !== true || msg.direction !== 'to-guest') return;

    if (msg.kind === 'response' && msg.id && pending.has(msg.id)) {
      var entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(msg.error || 'Request rejected');
      return;
    }

    if (msg.kind === 'init' && msg.payload) {
      state.user = msg.payload.user || null;
      state.context = msg.payload.context || null;
      state.players = Array.isArray(msg.payload.players) ? msg.payload.players : [];
      state.gameState = msg.payload.state !== undefined ? msg.payload.state : null;
      if (!state.ready) {
        state.ready = true;
        readyResolve({
          user: state.user,
          context: state.context,
          players: state.players,
          state: state.gameState,
        });
      }
      return;
    }

    if (msg.kind === 'event') {
      if (msg.event === 'state') {
        state.gameState = msg.data;
        emit('state', msg.data);
      } else if (msg.event === 'players') {
        state.players = Array.isArray(msg.data) ? msg.data : [];
        emit('players', state.players);
      } else if (msg.event === 'theme') {
        if (state.context) state.context.theme = msg.data;
        emit('theme', msg.data);
      } else if (msg.event === 'close') {
        emit('close', msg.data);
      }
    }
  });

  function ensureReady() {
    if (state.ready) return Promise.resolve();
    return readyPromise;
  }

  var Nebron = {
    __initialized: true,
    version: '1.0.0',

    ready: function () {
      if (!state.ready && window.parent && window.parent !== window) {
        callHost('ready', { ticket: ticket }, 12000)
          .then(function (data) {
            if (data) {
              state.user = data.user || state.user;
              state.context = data.context || state.context;
              state.players = Array.isArray(data.players) ? data.players : state.players;
              if (data.state !== undefined) state.gameState = data.state;
            }
            if (!state.ready) {
              state.ready = true;
              readyResolve({
                user: state.user,
                context: state.context,
                players: state.players,
                state: state.gameState,
              });
            }
          })
          .catch(function (err) {
            if (!state.ready) readyReject(err);
          });
      }
      return readyPromise;
    },

    user: {
      get: function () {
        return ensureReady().then(function () {
          return state.user ? Object.assign({}, state.user) : null;
        });
      },
      getId: function () {
        return ensureReady().then(function () {
          return state.user ? state.user.id : null;
        });
      },
      getUsername: function () {
        return ensureReady().then(function () {
          return state.user ? state.user.username : null;
        });
      },
      getDisplayName: function () {
        return ensureReady().then(function () {
          return state.user ? state.user.displayName : null;
        });
      },
      getAvatar: function () {
        return ensureReady().then(function () {
          return state.user ? state.user.avatarUrl : null;
        });
      },
      isVerified: function () {
        return ensureReady().then(function () {
          return Boolean(state.user && state.user.isVerified);
        });
      },
    },

    context: {
      get: function () {
        return ensureReady().then(function () {
          return state.context ? Object.assign({}, state.context) : null;
        });
      },
      getSpaceId: function () {
        return ensureReady().then(function () {
          return state.context ? state.context.spaceId : null;
        });
      },
      getChannelId: function () {
        return ensureReady().then(function () {
          return state.context ? state.context.channelId : null;
        });
      },
      getInstanceId: function () {
        return ensureReady().then(function () {
          return state.context ? state.context.instanceId : null;
        });
      },
      getBotId: function () {
        return ensureReady().then(function () {
          return state.context ? state.context.botId : null;
        });
      },
      getTheme: function () {
        return ensureReady().then(function () {
          return (state.context && state.context.theme) || 'dark';
        });
      },
      getPlatform: function () {
        return ensureReady().then(function () {
          return (state.context && state.context.platform) || 'web';
        });
      },
    },

    players: {
      list: function () {
        return ensureReady().then(function () {
          return state.players.slice();
        });
      },
      onChange: function (cb) {
        listeners.players.add(cb);
        return function () {
          listeners.players.delete(cb);
        };
      },
    },

    game: {
      getState: function () {
        return ensureReady().then(function () {
          return state.gameState;
        });
      },
      onState: function (cb) {
        listeners.state.add(cb);
        return function () {
          listeners.state.delete(cb);
        };
      },
      sendAction: function (action, payload) {
        return ensureReady().then(function () {
          return callHost('game.sendAction', { action: String(action || ''), payload: payload ?? null });
        });
      },
      submitScore: function (score, meta) {
        return ensureReady().then(function () {
          return callHost('game.submitScore', { score: Number(score || 0), meta: meta ?? null });
        });
      },
    },

    ui: {
      resize: function (heightPx) {
        return callHost('ui.resize', { height: Math.max(180, Math.min(1200, Number(heightPx || 480))) });
      },
      expandFullscreen: function () {
        return callHost('ui.expandFullscreen', {});
      },
      toast: function (message, variant) {
        return callHost('ui.toast', { message: String(message || '').slice(0, 200), variant: variant || 'default' });
      },
      copy: function (text) {
        return callHost('ui.copy', { text: String(text || '').slice(0, 2000) });
      },
      close: function () {
        return callHost('ui.close', {});
      },
      onThemeChange: function (cb) {
        listeners.theme.add(cb);
        return function () {
          listeners.theme.delete(cb);
        };
      },
      onClose: function (cb) {
        listeners.close.add(cb);
        return function () {
          listeners.close.delete(cb);
        };
      },
    },
  };

  window.Nebron = Nebron;

  // Kick off handshake immediately if inside an iframe
  if (window.parent && window.parent !== window) {
    Nebron.ready().catch(function () {});
  }
})();
`;
}
