"use strict";

// Loads spicetify-connect-api.js into a sandbox with a fake Spicetify API and a
// fake WebSocket, so the extension can be tested without Spotify or a server.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const Ajv2020 = require("ajv/dist/2020");

const EXTENSION = path.join(__dirname, "..", "spicetify-connect-api.js");
const SCHEMA = path.join(__dirname, "..", "protocol", "messages.schema.json");

// Every message the extension sends is checked against the protocol schema.
const validateMessage = new Ajv2020({ allErrors: true, strict: false })
    .compile(JSON.parse(fs.readFileSync(SCHEMA, "utf8")));
const schemaErrors = [];

class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances = [];

    constructor(url) {
        this.url = url;
        this.readyState = FakeWebSocket.CONNECTING;
        this.sent = [];
        FakeWebSocket.instances.push(this);
    }

    send(data) {
        const message = JSON.parse(data);
        if (!validateMessage(message)) {
            schemaErrors.push({ message, errors: validateMessage.errors });
        }
        this.sent.push(message);
    }

    close() {
        this.readyState = FakeWebSocket.CLOSED;
    }

    // Test helpers
    open() {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
    }

    async receive(message) {
        this.onmessage?.({ data: JSON.stringify(message) });
        // Let asynchronous command handlers (e.g. awaited playUri) finish.
        await new Promise((resolve) => setImmediate(resolve));
    }

    serverClose(code = 1006) {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code });
    }
}

function createElement(tagName) {
    return {
        tagName,
        style: {},
        attributes: {},
        children: [],
        textContent: "",
        value: "",
        setAttribute(name, value) {
            this.attributes[name] = String(value);
        },
        appendChild(child) {
            this.children.push(child);
            return child;
        },
        set innerHTML(_value) {
            throw new Error("innerHTML must not be used");
        }
    };
}

function findAll(node, predicate, found = []) {
    if (predicate(node)) found.push(node);
    for (const child of node.children || []) findAll(child, predicate, found);
    return found;
}

function loadExtension({ playerData = null, settings = {}, ready = true, notifications: canNotify = true } = {}) {
    FakeWebSocket.instances = [];
    schemaErrors.length = 0;
    const calls = [];
    const notifications = [];
    const listeners = {};
    const storage = new Map(Object.entries({
        "spicetify-connect-api:server_url": "ws://127.0.0.1:9090",
        "spicetify-connect-api:api_key": "secret",
        ...settings
    }));
    const updateListeners = [];
    const player = {
        // Until Spotify has created its player, all getters throw like the real ones.
        ready,
        volume: 0.42,
        heart: true,
        repeat: 0,
        shuffle: false,
        paused: false,
        playUriError: null,
        seekError: null,
        position: { ms: 5000, at: Date.now() },
        // Like Spicetify, the position advances with the clock while playing.
        get progress() {
            return this.position.ms + (this.paused ? 0 : Date.now() - this.position.at);
        },
        set progress(ms) {
            this.position = { ms, at: Date.now() };
        }
    };
    const get = (read) => () => {
        if (!player.ready) throw new TypeError("Cannot read properties of undefined (reading '_state')");
        return read();
    };
    const record = (name) => (...args) => calls.push({ name, args });
    const ui = { menuCallback: null, modal: null };

    const Spicetify = {
        Player: {
            data: playerData,
            play: record("play"),
            pause: record("pause"),
            togglePlay: record("togglePlay"),
            next: record("next"),
            back: record("back"),
            seek: record("seek"),
            setVolume: (level) => { player.volume = level; calls.push({ name: "setVolume", args: [level] }); },
            setRepeat: record("setRepeat"),
            setShuffle: record("setShuffle"),
            setMute: record("setMute"),
            setHeart: (value) => { player.heart = value; calls.push({ name: "setHeart", args: [value] }); },
            getHeart: get(() => {
                // The real getter throws for items without metadata.
                if (player.heart === undefined) throw new TypeError("metadata is undefined");
                return player.heart;
            }),
            // Spicetify defines "muted" as volume 0.
            getMute: get(() => player.volume === 0),
            getProgress: get(() => player.progress),
            getVolume: get(() => player.volume),
            isPlaying: get(() => !player.paused),
            getShuffle: get(() => player.shuffle),
            getRepeat: get(() => player.repeat),
            origin: {
                _events: {
                    addListener: (type, callback) => { if (type === "update") updateListeners.push(callback); }
                }
            },
            playUri: async (uri) => {
                calls.push({ name: "playUri", args: [uri] });
                if (player.playUriError) throw new Error(player.playUriError);
            },
            addEventListener: (type, callback) => {
                (listeners[type] ||= []).push(callback);
            }
        },
        Platform: {
            PlayerAPI: {
                seekTo: async (ms) => {
                    calls.push({ name: "PlayerAPI.seekTo", args: [ms] });
                    if (player.seekError) throw new Error(player.seekError);
                }
            }
        },
        LocalStorage: {
            get: (key) => (storage.has(key) ? storage.get(key) : null),
            set: (key, value) => storage.set(key, String(value))
        },
        Menu: {
            Item: class {
                constructor(_name, _enabled, onClick) { ui.menuCallback = onClick; }
                register() {}
            }
        },
        PopupModal: {
            display: ({ content }) => { ui.modal = content; },
            hide: () => { ui.modal = null; }
        },
        // Resolved late by Spicetify, so it can be missing when the extension connects.
        showNotification: canNotify ? (text, isError = false) => notifications.push({ text, isError }) : undefined,
        React: {},
        ReactDOM: {},
        URI: {}
    };

    const timers = new Set();
    const track = (create, clear) => [
        (...args) => { const id = create(...args); timers.add({ id, clear }); return id; },
        clear
    ];
    const [trackedSetTimeout, trackedClearTimeout] = track(setTimeout, clearTimeout);
    const [trackedSetInterval, trackedClearInterval] = track(setInterval, clearInterval);

    const context = vm.createContext({
        Spicetify,
        window: { Spicetify },
        document: { createElement },
        console: { log() {}, info() {}, warn() {}, error() {} },
        WebSocket: FakeWebSocket,
        URL,
        Blob,
        setTimeout: trackedSetTimeout,
        clearTimeout: trackedClearTimeout,
        setInterval: trackedSetInterval,
        clearInterval: trackedClearInterval
    });
    vm.runInContext(fs.readFileSync(EXTENSION, "utf8"), context, { filename: EXTENSION });

    return {
        calls,
        notifications,
        schemaErrors,
        listeners,
        storage,
        player,
        ui,
        sockets: FakeWebSocket.instances,
        latestSocket: () => FakeWebSocket.instances.at(-1),
        // Spotify's own "update" event, fired synchronously on every state change.
        update: async () => {
            updateListeners.forEach((callback) => callback({ data: playerData ?? {} }));
            await new Promise((resolve) => setImmediate(resolve));
        },
        callsOf: (name) => calls.filter((c) => c.name === name).map((c) => c.args),
        findAll,
        dispose: () => {
            for (const { id, clear } of timers) clear(id);
        }
    };
}

module.exports = { loadExtension, FakeWebSocket };
