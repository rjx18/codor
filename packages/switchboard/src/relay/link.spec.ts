import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { SessionInitiator, StreamKind, StreamMux, generateTunnelKeypair } from '@codor/tunnel';

import { RelayLink, dialWs, type RelaySocket } from './link.js';
import { DEFAULT_RELAY_ALIAS, RelayStore } from './store.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-link-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const prefixConn = (connId: number, payload: Uint8Array) => {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, connId, false);
  out.set(payload, 4);
  return out;
};
const readConn = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);

function fakeSocket() {
  const sent: Uint8Array[] = [];
  const handlers: { message?: (d: Uint8Array, b: boolean) => void; open?: () => void; close?: () => void } = {};
  const socket: RelaySocket = {
    // Keepalive probes aren't handshake/mux traffic — don't record them, so the
    // existing wire assertions stay about the frames they mean to test.
    send: (data) => {
      if (data === 'codor-ping') return;
      sent.push(typeof data === 'string' ? new TextEncoder().encode(data) : data);
    },
    close: () => handlers.close?.(),
    onMessage: (cb) => (handlers.message = cb),
    onOpen: (cb) => (handlers.open = cb),
    onClose: (cb) => (handlers.close = cb),
    onError: () => {},
  };
  return { socket, sent, deliver: (d: Uint8Array) => handlers.message?.(d, true), open: () => handlers.open?.() };
}

function enabledStore() {
  const store = new RelayStore(dir);
  store.enable('ws://relay.test');
  return store;
}

// harn:assume relay-host-opening-attempt-is-bounded ref=relay-host-opening-timeout-regression
describe('relay host opening deadline', () => {
  // harn:assume relay-host-address-budget-is-per-dial ref=relay-host-address-options-regression
  it('sets the per-address budget alongside the host opening timeout only on bounded dials', async () => {
    const construct = vi.fn();
    vi.resetModules();
    vi.doMock('ws', () => ({
      default: class {
        binaryType?: string;
        constructor(...args: unknown[]) { construct(...args); }
      },
    }));
    try {
      const { dialWs: dialWithMock } = await import('./link.js');
      dialWithMock('wss://relay.invalid', 10_000);
      expect(construct).toHaveBeenNthCalledWith(1, 'wss://relay.invalid', {
        handshakeTimeout: 10_000,
        autoSelectFamilyAttemptTimeout: 2000,
      });
      dialWithMock('ws://127.0.0.1:1/ws');
      expect(construct).toHaveBeenNthCalledWith(2, 'ws://127.0.0.1:1/ws');
    } finally {
      vi.doUnmock('ws');
      vi.resetModules();
    }
  });
  // harn:end relay-host-address-budget-is-per-dial

  it('surfaces a stalled opening handshake through the ordinary error and close path', async () => {
    const server = createNetServer((peer) => {
      peer.on('data', () => {
        // Accept the TCP connection and WebSocket request but never answer it.
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener address');

    const socket = dialWs(`ws://127.0.0.1:${address.port}`, 250);
    const events: string[] = [];
    socket.onOpen(() => events.push('open'));
    socket.onError((error) => events.push(`error:${String(error)}`));
    const closed = new Promise<void>((resolve) => socket.onClose(() => {
      events.push('close');
      resolve();
    }));
    try {
      await closed;
      expect(events[0]).toContain('Opening handshake has timed out');
      expect(events).toEqual([expect.stringContaining('error:'), 'close']);
      expect(events).not.toContain('open');
    } finally {
      socket.terminate?.();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('does not terminate a healthy opened socket after the opening deadline', async () => {
    const server = createHttpServer();
    const wss = new WebSocketServer({ server });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener address');

    const socket = dialWs(`ws://127.0.0.1:${address.port}`, 250);
    let closed = false;
    socket.onClose(() => { closed = true; });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onOpen(resolve);
        socket.onError(reject);
      });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(closed).toBe(false);
    } finally {
      socket.close(1000, 'test complete');
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('routes a pre-open timeout through one retry/fallback and stop cancels recovery', () => {
    const store = new RelayStore(dir);
    store.enable();
    const dialed: string[] = [];
    const openingTimeouts: Array<number | undefined> = [];
    const sockets: ReturnType<typeof fakeSocket>[] = [];
    const retries: Array<() => void> = [];
    const cleared: unknown[] = [];
    const link = new RelayLink({
      store,
      loopbackPort: 1,
      isDeviceActive: () => true,
      jitter: () => 0,
      dialSession: (url, openingTimeoutMs) => {
        dialed.push(url);
        openingTimeouts.push(openingTimeoutMs);
        const socket = fakeSocket();
        sockets.push(socket);
        return socket.socket;
      },
      setTimeoutFn: (callback) => {
        retries.push(callback);
        return retries.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle) => { cleared.push(handle); },
    });

    link.start();
    sockets[0]!.socket.close();
    expect(retries).toHaveLength(1);
    retries[0]!();
    expect(dialed[0]).toContain('relay.codor.app');
    expect(dialed[1]).toContain('workers.dev');
    expect(openingTimeouts).toEqual([10_000, 10_000]);
    sockets[1]!.open();
    expect(store.dialUrl).toContain('workers.dev');

    sockets[1]!.socket.close();
    expect(retries).toHaveLength(2);
    link.stop();
    expect(cleared).toContain(2);
    retries[1]!();
    expect(dialed).toHaveLength(2);
  });
});
// harn:end relay-host-opening-attempt-is-bounded

function controlledLoopback() {
  const handlers: {
    message?: (data: Uint8Array, binary: boolean) => void;
    open?: () => void;
    close?: (code?: number, reason?: string) => void;
    error?: (error: unknown) => void;
  } = {};
  let closeCount = 0;
  const sent: Array<Uint8Array | string> = [];
  const socket: RelaySocket = {
    send: (data) => sent.push(data),
    close: () => { closeCount += 1; },
    onMessage: (cb) => { handlers.message = cb; },
    onOpen: (cb) => { handlers.open = cb; },
    onClose: (cb) => { handlers.close = cb; },
    onError: (cb) => { handlers.error = cb; },
  };
  return {
    socket,
    sent,
    closeCount: () => closeCount,
    open: () => handlers.open?.(),
    message: (data: Uint8Array) => handlers.message?.(data, true),
    close: (code?: number) => handlers.close?.(code, ''),
    error: (error: unknown) => handlers.error?.(error),
  };
}

function connectedMux(options: {
  fetchLoopback?: (input: string, init?: RequestInit) => Promise<Response>;
  onError?: (error: unknown) => void;
} = {}) {
  const store = enabledStore();
  const clientStatic = generateTunnelKeypair();
  store.addDevice({ device_id: 'dev-bridge', client_static_pub: b64(clientStatic.publicKey) });
  const relay = fakeSocket();
  const loopback = controlledLoopback();
  const link = new RelayLink({
    store,
    loopbackPort: 1,
    isDeviceActive: () => true,
    dialSession: () => relay.socket,
    dialLoopback: () => loopback.socket,
    ...(options.fetchLoopback && { fetchLoopback: options.fetchLoopback }),
    ...(options.onError && { onError: options.onError }),
  });
  link.start();
  relay.open();
  const connId = 17;
  const initiator = new SessionInitiator({
    clientStatic,
    hostStaticPub: store.hostStatic.publicKey,
    sessionId: store.sessionIdBytes,
  });
  relay.deliver(prefixConn(connId, initiator.start()));
  const msg2 = relay.sent.shift()!.subarray(4);
  relay.deliver(prefixConn(connId, initiator.receiveMsg2(msg2)));
  const channel = initiator.channel();
  const mux = new StreamMux({
    role: 'client',
    flushBytes: 1,
    onPacket: (packet) => relay.deliver(prefixConn(connId, channel.seal(packet))),
    onStream: () => {},
  });
  return { link, loopback, mux, relay, channel };
}

describe('RelayLink backoff', () => {
  it('grows exponentially 1s→60s and caps, plus jitter', () => {
    const store = enabledStore();
    const link = new RelayLink({ store, loopbackPort: 1, isDeviceActive: () => true, jitter: () => 0, dialSession: () => fakeSocket().socket });
    expect(link.backoffDelay(0)).toBe(1000);
    expect(link.backoffDelay(1)).toBe(2000);
    expect(link.backoffDelay(2)).toBe(4000);
    expect(link.backoffDelay(5)).toBe(32000);
    expect(link.backoffDelay(6)).toBe(60000); // 64s capped to 60s
    expect(link.backoffDelay(20)).toBe(60000);
    const jittered = new RelayLink({ store, loopbackPort: 1, isDeviceActive: () => true, jitter: () => 0.5, dialSession: () => fakeSocket().socket });
    expect(jittered.backoffDelay(0)).toBe(1500); // base + 0.5*1000
  });
});

describe('RelayLink handshake admission', () => {
  it('completes the KK handshake for an active device and refuses a revoked one', () => {
    const store = enabledStore();
    const clientStatic = generateTunnelKeypair();
    store.addDevice({ device_id: 'dev-1', client_static_pub: b64(clientStatic.publicKey) });

    // --- active device: msg1 → msg2 is returned ---
    let active = true;
    const relay = fakeSocket();
    const link = new RelayLink({
      store,
      loopbackPort: 1,
      isDeviceActive: () => active,
      dialSession: () => relay.socket,
    });
    link.start();
    relay.open();

    const initiator = new SessionInitiator({ clientStatic, hostStaticPub: store.hostStatic.publicKey, sessionId: store.sessionIdBytes });
    relay.deliver(prefixConn(5, initiator.start())); // msg1
    expect(relay.sent).toHaveLength(1);
    expect(readConn(relay.sent[0])).toBe(5);
    const msg2 = relay.sent[0].subarray(4);
    // The initiator accepts msg2 and produces msg3 → handshake is real, not a stub.
    expect(() => initiator.receiveMsg2(msg2)).not.toThrow();

    // --- revoked device: a fresh connection's msg1 yields no msg2 ---
    active = false;
    const other = new SessionInitiator({ clientStatic, hostStaticPub: store.hostStatic.publicKey, sessionId: store.sessionIdBytes });
    relay.deliver(prefixConn(9, other.start()));
    expect(relay.sent.some((m) => readConn(m) === 9)).toBe(false); // refused, silent
  });

  it('refuses an unknown kid (device not in the store)', () => {
    const store = enabledStore();
    const relay = fakeSocket();
    const link = new RelayLink({ store, loopbackPort: 1, isDeviceActive: () => true, dialSession: () => relay.socket });
    link.start();
    relay.open();
    const stranger = new SessionInitiator({ clientStatic: generateTunnelKeypair(), hostStaticPub: store.hostStatic.publicKey, sessionId: store.sessionIdBytes });
    relay.deliver(prefixConn(3, stranger.start()));
    expect(relay.sent).toHaveLength(0);
  });
});

// harn:assume relay-bridge-callbacks-retire-before-mux-streams ref=relay-bridge-lifecycle-regression
describe('RelayLink loopback bridge lifecycle', () => {
  it('preserves revocation before retiring the loopback callback', () => {
    const errors: unknown[] = [];
    const { link, mux, relay, channel } = connectedMux({ onError: (error) => errors.push(error) });
    const stream = mux.openStream(StreamKind.APP_WS);
    const reasons: string[] = []; stream.onReset = (reason) => reasons.push(reason);
    link.dropDevice('dev-bridge');
    for (const packet of relay.sent.splice(0)) mux.receivePacket(channel.open(packet.subarray(4)));
    expect(reasons).toEqual(['loopback-close-4403']);
    relay.deliver(prefixConn(17, new Uint8Array(80)));
    expect(errors).toEqual([]);
    link.stop();
  });
  it('stops pulling a slow HTTP consumer while app traffic can still progress', async () => {
    let pulls = 0; let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(64 * 1024)); },
      cancel() { cancelled = true; },
    }));
    const { link, mux, loopback, relay } = connectedMux({ fetchLoopback: async () => response });
    try {
      const http = mux.openStream(StreamKind.HTTP);
      http.sendHead({ method: 'GET', target: '/api/rooms', headers: {} }); http.end();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(pulls).toBeGreaterThan(0);
      expect(pulls).toBeLessThanOrEqual(12);
      const count = relay.sent.length;
      mux.openStream(StreamKind.APP_WS);
      loopback.open(); loopback.message(new TextEncoder().encode('interactive'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(relay.sent.length).toBeGreaterThan(count);
      expect(pulls).toBeLessThanOrEqual(12);
      http.reset('cancel slow consumer');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(cancelled).toBe(true);
    } finally { link.stop(); }
  });
  it('ignores late WebSocket callbacks after teardown and closes only once', () => {
    const errors: unknown[] = [];
    const { link, loopback, mux, relay } = connectedMux({ onError: (error) => errors.push(error) });
    mux.openStream(StreamKind.APP_WS, { token: new TextEncoder().encode('token') });
    loopback.open();

    link.stop();
    expect(loopback.closeCount()).toBe(1);
    expect(() => loopback.message(new TextEncoder().encode('late'))).not.toThrow();
    expect(() => loopback.open()).not.toThrow();
    expect(() => loopback.close(1000)).not.toThrow();
    expect(() => loopback.close(4401)).not.toThrow();
    expect(() => loopback.error(new Error('late loopback error'))).not.toThrow();
    expect(() => relay.deliver(prefixConn(17, new Uint8Array([7])))).not.toThrow();
    link.stop();
    expect(loopback.closeCount()).toBe(1);
    expect(errors).toEqual([]);
  });

  it('reports a genuine active loopback error and retires duplicate callbacks', () => {
    const errors: unknown[] = [];
    const { link, loopback, mux } = connectedMux({ onError: (error) => errors.push(error) });
    mux.openStream(StreamKind.APP_WS, { token: new TextEncoder().encode('token') });
    const failure = new Error('active loopback failed');
    loopback.error(failure);
    loopback.error(new Error('duplicate'));
    loopback.close(1011);
    expect(errors).toEqual([failure]);
    expect(loopback.closeCount()).toBe(1);
    link.stop();
  });

  it('does not write a late HTTP response body into a stream retired by teardown', async () => {
    const errors: unknown[] = [];
    let resolveFetch!: (response: Response) => void;
    const fetchLoopback = () => new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const { link, mux } = connectedMux({ fetchLoopback, onError: (error) => errors.push(error) });
    const stream = mux.openStream(StreamKind.HTTP);
    stream.sendHead({ method: 'GET', target: '/api/rooms', headers: {} });
    stream.end();
    link.stop();

    resolveFetch(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual([]);
  });
});
// harn:end relay-bridge-callbacks-retire-before-mux-streams

describe('RelayLink keepalive (§4.1 half-open detection)', () => {
  // A socket whose graceful close() never fires a close event — exactly the
  // half-open case where waiting on onClose would stall forever.
  function silentSocket() {
    const sent: (Uint8Array | string)[] = [];
    const handlers: { open?: () => void; close?: () => void } = {};
    let terminated = false;
    const socket: RelaySocket = {
      send: (data) => sent.push(data),
      close: () => {}, // deliberately never fires the close event
      terminate: () => {
        terminated = true;
      },
      onMessage: () => {},
      onOpen: (cb) => (handlers.open = cb),
      onClose: (cb) => (handlers.close = cb),
      onError: () => {},
    };
    return { socket, sent, open: () => handlers.open?.(), isTerminated: () => terminated };
  }

  it('terminates and reconnects a half-open session even when close() never fires a close event', () => {
    const store = enabledStore();
    const first = silentSocket();
    const second = fakeSocket();
    const dialed = [first.socket, second.socket];
    let index = 0;
    let tick: (() => void) | undefined;
    const reconnects: (() => void)[] = [];
    const link = new RelayLink({
      store,
      loopbackPort: 1,
      isDeviceActive: () => true,
      jitter: () => 0,
      dialSession: () => dialed[index++]!,
      setIntervalFn: (cb) => {
        tick = cb;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {},
      setTimeoutFn: (cb) => {
        reconnects.push(cb);
        return 2 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    link.start();
    first.open(); // keepalive arms + immediate probe
    expect(first.sent).toEqual(['codor-ping']);
    tick!(); // second probe, still no answer
    expect(first.sent).toEqual(['codor-ping', 'codor-ping']);
    expect(reconnects).toHaveLength(0);
    tick!(); // two unanswered → dead: terminate + reconnect WITHOUT a close event
    expect(first.isTerminated()).toBe(true);
    expect(reconnects).toHaveLength(1);
    reconnects[0]!();
    expect(index).toBe(2); // dialed a fresh session socket
  });

  it('keeps the session alive while traffic arrives', () => {
    const store = enabledStore();
    const relay = fakeSocket();
    let tick: (() => void) | undefined;
    const reconnects: (() => void)[] = [];
    const link = new RelayLink({
      store,
      loopbackPort: 1,
      isDeviceActive: () => true,
      dialSession: () => relay.socket,
      setIntervalFn: (cb) => {
        tick = cb;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {},
      setTimeoutFn: (cb) => {
        reconnects.push(cb);
        return 2 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    link.start();
    relay.open();
    for (let i = 0; i < 6; i += 1) {
      tick!();
      relay.deliver(new TextEncoder().encode('codor-pong')); // a pong resets the probe
    }
    expect(reconnects).toHaveLength(0); // never declared dead
    link.stop();
  });
});

describe('RelayLink dial failover (P6b, default canonical only)', () => {
  const failoverLink = (store: RelayStore) => {
    const dialed: string[] = [];
    const socks: ReturnType<typeof fakeSocket>[] = [];
    let pending: (() => void) | undefined;
    const link = new RelayLink({
      store,
      loopbackPort: 1,
      isDeviceActive: () => true,
      jitter: () => 0,
      dialSession: (url) => {
        dialed.push(url);
        const f = fakeSocket();
        socks.push(f);
        return f.socket;
      },
      setTimeoutFn: (cb) => {
        pending = cb;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {},
    });
    return { link, dialed, socks, fire: () => pending?.() };
  };

  it('fails over canonical→alias on a connect failure and caches the alias winner', () => {
    const store = new RelayStore(dir);
    store.enable(); // default canonical
    const { link, dialed, socks, fire } = failoverLink(store);
    link.start();
    expect(dialed[0]).toContain('relay.codor.app'); // dials the canonical winner first
    socks[0].socket.close(); // connect failure — never opened
    fire(); // the scheduled reconnect runs
    expect(dialed[1]).toContain('workers.dev'); // alternated to the alias
    socks[1].open(); // the alias establishes the session
    expect(store.dialUrl).toBe(DEFAULT_RELAY_ALIAS); // winner cached for next time
    link.stop();
  });

  it('a custom relay_url never falls back to the alias', () => {
    const store = new RelayStore(dir);
    store.enable('wss://relay.mine.example');
    const { link, dialed, socks, fire } = failoverLink(store);
    link.start();
    socks[0].socket.close();
    fire();
    expect(dialed.every((url) => url.includes('relay.mine.example'))).toBe(true);
    expect(dialed.some((url) => url.includes('workers.dev'))).toBe(false);
    link.stop();
  });

  it('escalates to the sibling after repeated early deaths (open-then-blackhole)', () => {
    const store = new RelayStore(dir);
    store.enable(); // default canonical
    const { link, dialed, socks, fire } = failoverLink(store);
    link.start();
    expect(dialed[0]).toContain('relay.codor.app'); // canonical winner first
    // First early death: opened (proxy upgrade) but no activity → does NOT alternate yet.
    socks[0].open();
    socks[0].socket.close();
    fire();
    expect(dialed[1]).toContain('relay.codor.app'); // still the winner (transient-tolerant)
    // Second consecutive early death → escalate to the sibling.
    socks[1].open();
    socks[1].socket.close();
    fire();
    expect(dialed[2]).toContain('workers.dev'); // failed over after EARLY_DEATH_LIMIT
    link.stop();
  });

  it('a healthy winner that drops reconnects to the same winner, never ping-ponging', () => {
    const store = new RelayStore(dir);
    store.enable(); // default canonical
    const { link, dialed, socks, fire } = failoverLink(store);
    link.start();
    socks[0].open();
    socks[0].deliver(new TextEncoder().encode('codor-pong')); // inbound activity → proves healthy
    socks[0].socket.close(); // a transient mid-session drop
    fire();
    expect(dialed[1]).toContain('relay.codor.app'); // stays on the winner (no alternate)
    link.stop();
  });
});
