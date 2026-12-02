"use strict";

/**
 * Syncs all sessions and settings with the Azure Static Web Apps API (api/src/sync.js).
 * Stays dormant unless the page is served by Static Web Apps to a signed-in user.
 *
 * The synced copy is the same bundle as a file export. Local changes are detected by comparing a hash
 * of that bundle with the hash recorded at the last sync, so nothing is pushed unless the data changed.
 * Rules when the cloud copy differs from the last one this device saw:
 * - a device that has never synced, or has no local changes, adopts the cloud copy and reloads;
 * - a device with local changes overwrites the cloud copy; the server backs up what it replaces.
 */
var azureSync = execMain(function() {
	var API_URL = '/api/data';
	var STATE_KEY = 'azsync';
	var PUSH_INTERVAL = 60000;
	var START_DELAY = 2000;
	var KEEPALIVE_LIMIT = 60000;
	var PRESERVED_KEYS = ['devData', 'wcaData', 'gglData', 'locData'];

	var enabled = false;
	var applying = false;
	var authLost = false;
	var changed = false;
	var running = null;

	// {etag: cloud etag at the last sync, hash: local bundle hash at the last sync, rebase: hash not yet taken}
	function loadState() {
		try {
			var st = JSON.parse(localStorage[STATE_KEY] || '{}');
			return st && typeof st == 'object' ? st : {};
		} catch (e) {
			return {};
		}
	}

	function saveState(st) {
		localStorage[STATE_KEY] = JSON.stringify(st);
	}

	function notify(msg) {
		console.log('[azsync] ' + msg);
		logohint.push(msg);
	}

	function disable(msg) {
		enabled = false;
		notify(msg);
	}

	function exportLocal() {
		return storage.exportAll().then(function(exportObj) {
			exportObj['properties'] = mathlib.str2obj(localStorage['properties']);
			return JSON.stringify(exportObj);
		});
	}

	function sha256(str) {
		return window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)).then(function(buf) {
			var bytes = new Uint8Array(buf);
			var hex = '';
			for (var i = 0; i < bytes.length; i++) {
				hex += (bytes[i] + 0x100).toString(16).slice(1);
			}
			return hex;
		});
	}

	function gzip(str) {
		return new Response(new Response(str).body.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
	}

	function gunzip(buf) {
		var bytes = new Uint8Array(buf);
		if (bytes[0] != 0x1f || bytes[1] != 0x8b) {
			return new Response(buf).text();
		}
		return new Response(new Response(buf).body.pipeThrough(new DecompressionStream('gzip'))).text();
	}

	function request(method, query, headers, body, keepalive) {
		return fetch(API_URL + query, {
			'method': method,
			'headers': headers,
			'body': body,
			'credentials': 'same-origin',
			'cache': 'no-store',
			'redirect': 'manual',
			'keepalive': !!keepalive
		}).then(function(resp) {
			// an expired Static Web Apps session turns API calls into a redirect to the login page
			if (resp.type == 'opaqueredirect' || resp.status == 401) {
				if (!authLost) {
					notify('Azure sync: signed out. Switch away and back, or reload, to sign in again');
				}
				authLost = true;
				throw new Error('signed out');
			}
			if (resp.status == 403 || resp.status == 500) {
				return resp.json().then(null, function() {
					return {};
				}).then(function(err) {
					// 403, or 500 naming the caller: ALLOWED_USER_ID is missing or doesn't list this account
					if (err['userId']) {
						disable('Azure sync is off: ' + err['error'] + '. Your userId is ' + err['userId']);
					}
					throw new Error(method + ' ' + resp.status + ': ' + err['error']);
				});
			}
			return resp;
		});
	}

	// Guards against a reload loop if the cloud copy keeps changing (or never settles).
	function reloadAllowed() {
		try {
			var now = $.now();
			var recent = JSON.parse(window.sessionStorage['azsyncReloads'] || '[]').filter(function(t) {
				return now - t < 60000;
			});
			if (recent.length >= 3) {
				return false;
			}
			recent.push(now);
			window.sessionStorage['azsyncReloads'] = JSON.stringify(recent);
		} catch (e) {}
		return true;
	}

	// Same steps as a file import (exportFunc loadData), without the confirmation.
	function applyRemote(text, etag) {
		var data = JSON.parse(text);
		if (!reloadAllowed()) {
			disable('Azure sync paused: cloud data keeps changing. Reload to retry');
			return;
		}
		applying = true;
		if ('properties' in data) {
			var keep = {};
			for (var i = 0; i < PRESERVED_KEYS.length; i++) {
				keep[PRESERVED_KEYS[i]] = localStorage[PRESERVED_KEYS[i]];
			}
			localStorage.clear();
			for (var key in keep) {
				if (keep[key] != undefined) {
					localStorage[key] = keep[key];
				}
			}
			localStorage['properties'] = mathlib.obj2str(data['properties']);
			kernel.loadProp();
		}
		// if the page closes mid-import, the next load treats this device as new and adopts the cloud copy again
		saveState({});
		// importAll clears the whole object store, which also holds the background image
		return storage.getKey('bgImgFile').then(function(bgImg) {
			return storage.importAll(data).then(function() {
				return bgImg != undefined && storage.setKey('bgImgFile', bgImg);
			});
		}).then(function() {
			// the reloaded page re-exports slightly differently (e.g. default-valued settings dropped),
			// so the hash of the synced state is taken on the next load
			saveState({'etag': etag, 'rebase': true});
			location.reload();
		});
	}

	function runSync(full, keepalive) {
		var st = loadState();
		var local, localHash, dirty;

		function push(mode) {
			return gzip(local).then(function(body) {
				var headers = {'Content-Type': 'application/octet-stream'};
				if (mode == 'force') {
					headers['x-cstimer-force'] = '1';
				} else if (mode == 'base') {
					headers['x-cstimer-base-etag'] = st['etag'];
				} // 'create': the server writes only if nothing is stored yet
				return request('POST', '', headers, body, keepalive && body.byteLength < KEEPALIVE_LIMIT);
			}).then(function(resp) {
				if (resp.status == 412) {
					return false;
				} else if (!resp.ok) {
					throw new Error('POST ' + resp.status);
				}
				saveState({'etag': resp.headers.get('x-cstimer-etag'), 'hash': localHash});
				return true;
			});
		}

		function reconcile() {
			var query = st['etag'] ? '?etag=' + encodeURIComponent(st['etag']) : '';
			return request('GET', query, {}).then(function(resp) {
				if (resp.status == 404) { // nothing in the cloud yet: this device seeds it
					return push('create');
				} else if (resp.status == 204) { // cloud copy unchanged since this device's last sync
					return !dirty || push('base');
				} else if (resp.status != 200) {
					throw new Error('GET ' + resp.status);
				}
				var etag = resp.headers.get('x-cstimer-etag');
				if (!st['etag'] || !dirty) {
					return resp.arrayBuffer().then(gunzip).then(function(text) {
						return applyRemote(text, etag);
					});
				}
				return push('force').then(function(ok) {
					if (ok) {
						notify('Azure sync: both devices changed; kept this one (old cloud copy backed up)');
					}
					return ok;
				});
			}).then(function(ok) {
				if (ok === false) {
					throw new Error('cloud data changed during sync');
				}
			});
		}

		return exportLocal().then(function(str) {
			local = str;
			return sha256(str);
		}).then(function(hash) {
			localHash = hash;
			if (st['rebase']) {
				st['hash'] = hash;
				delete st['rebase'];
				saveState(st);
			}
			dirty = st['hash'] != localHash;
			if (st['etag'] && !full) {
				if (!dirty) {
					return;
				}
				return push('base').then(function(ok) {
					// another device wrote since this one last synced
					if (!ok && !keepalive) {
						return reconcile();
					}
				});
			}
			// a device that has never synced must look at the cloud copy before writing
			return keepalive ? null : reconcile();
		});
	}

	// full: compare with the cloud copy (load, tab shown, back online); otherwise only push local changes
	function sync(full, keepalive) {
		if (!enabled || applying || authLost || running || navigator.onLine === false) {
			return running || Promise.resolve();
		}
		changed = false;
		running = runSync(full, keepalive).then(null, function(err) {
			changed = true;
			DEBUG && console.log('[azsync] sync failed', err);
		}).then(function() {
			running = null;
		});
		return running;
	}

	function markChanged() {
		changed = true;
	}

	// Marks before and after each write, so a push that exported mid-write still sees the change later.
	function watchStorage() {
		var rawSet = storage.set;
		var rawDel = storage.del;
		storage.set = function() {
			markChanged();
			return rawSet.apply(storage, arguments).then(function(times) {
				markChanged();
				return times;
			});
		};
		storage.del = function(sessionIdx, sessionIdxMax, callback) {
			markChanged();
			return rawDel.call(storage, sessionIdx, sessionIdxMax, function() {
				markChanged();
				callback && callback.apply(this, arguments);
			});
		};
		kernel.regListener('azsync', 'property', function(signal, value) {
			if (value[2] != 'set') {
				markChanged();
			}
		});
	}

	function detect() {
		if (typeof fetch == 'undefined' || typeof CompressionStream == 'undefined' || typeof DecompressionStream == 'undefined'
				|| !window.crypto || !window.crypto.subtle || typeof TextEncoder == 'undefined') {
			return Promise.resolve(false);
		}
		return fetch('/.auth/me', {
			'credentials': 'same-origin',
			'redirect': 'manual'
		}).then(function(resp) {
			return resp.ok ? resp.json() : null;
		}).then(function(me) {
			return !!(me && me['clientPrincipal']);
		}, function() {
			return false;
		});
	}

	function start() {
		enabled = true;
		watchStorage();
		setInterval(function() {
			if (changed) {
				sync(false);
			}
		}, PUSH_INTERVAL);
		document.addEventListener('visibilitychange', function() {
			if (document.visibilityState == 'hidden') {
				if (changed) {
					sync(false, true);
				}
			} else if (authLost) {
				// reloading sends the browser through the Entra sign-in; unsynced data waits in IndexedDB
				if (enabled && navigator.onLine !== false && reloadAllowed()) {
					location.reload();
				}
			} else {
				sync(true);
			}
		});
		window.addEventListener('online', function() {
			sync(true);
		});
		sync(true);
	}

	$(function() {
		setTimeout(function() {
			detect().then(function(ok) {
				ok && start();
			});
		}, START_DELAY);
	});

	return {
		sync: sync,
		getState: loadState
	};
});
