// OpenRGB Bridge Relay (Debug, Version 4)
// ---------------------------------------------------------------------------
// Hilfs-Plugin fuer das OpenRGB-Bridge-Addon unter SignalRGB 2.5.86.
// Problem: Im Geraete-Teil eines Addons ist "@SignalRGB/tcp" nicht verfuegbar.
// Loesung: Das Geraet schickt seine Farben per UDP an 127.0.0.1:46748.
// Dieses Plugin laeuft nur als Dienst (es meldet keine eigenen Geraete an),
// lauscht auf diesem Port und reicht die Farben per TCP an den OpenRGB-SDK-Server
// weiter. Es sendet nur "Direktmodus setzen" und "LED-Farben setzen" - dieselben
// Befehle, die das Original-Addon auch schickt.
// ---------------------------------------------------------------------------
import tcp from "@SignalRGB/tcp";
import udp from "@SignalRGB/udp";

export function Name() { return "OpenRGB Bridge Relay"; }
export function Version() { return "0.4-debug"; }
export function Type() { return "network"; }
export function Publisher() { return "OpenRGB Bridge (Patch)"; }
export function Size() { return [1, 1]; }
export function DefaultPosition() { return [0, 70]; }
export function DefaultScale() { return 1.0; }
export function ControllableParameters() { return []; }

// Dieses Plugin meldet keine Geraete an; die folgenden Funktionen werden nie genutzt.
export function Initialize() {}
export function Render() {}
export function Shutdown() {}

const RELAY_PORT = 46748;
const OPENRGB_HOST = "127.0.0.1";
const OPENRGB_PORT = 6742;
const CMD_SET_CLIENT_NAME = 50;
const CMD_UPDATE_LEDS = 1050;
const CMD_SET_CUSTOM_MODE = 1100;

function rlog(message) {
	try {
		service.log("[Relay] " + message);
	} catch (e) {
	}
}

const ONCE = {};
function rlogOnce(key, message) {
	if (ONCE[key]) {
		return;
	}
	ONCE[key] = true;
	rlog(message);
}

function u16(value) {
	value = value >>> 0;
	return [value & 0xFF, (value >>> 8) & 0xFF];
}

function u32(value) {
	value = value >>> 0;
	return [value & 0xFF, (value >>> 8) & 0xFF, (value >>> 16) & 0xFF, (value >>> 24) & 0xFF];
}

function clampByte(value) {
	const parsed = Number(value);
	if (isNaN(parsed) || parsed < 0) {
		return 0;
	}
	return parsed > 255 ? 255 : Math.floor(parsed);
}

function stringBytes(text) {
	const bytes = [];
	text = String(text || "");
	for (let i = 0; i < text.length; i++) {
		bytes.push(text.charCodeAt(i) & 0x7F);
	}
	bytes.push(0);
	return bytes;
}

function encodePacket(commandId, payload, deviceIndex) {
	return [0x4F, 0x52, 0x47, 0x42]
		.concat(u32(deviceIndex || 0))
		.concat(u32(commandId))
		.concat(u32(payload.length))
		.concat(payload);
}

function encodeUpdateLeds(colors) {
	let payload = u32(4 + 2 + 4 * colors.length).concat(u16(colors.length));
	for (let i = 0; i < colors.length; i++) {
		const c = Array.isArray(colors[i]) ? colors[i] : [0, 0, 0];
		payload = payload.concat(u32(clampByte(c[0]) | (clampByte(c[1]) << 8) | (clampByte(c[2]) << 16)));
	}
	return payload;
}

export function DiscoveryService() {
	this.IconUrl = "https://raw.githubusercontent.com/Fefedu973/SignalRGB-To-OpenRGB-Bridge/main/signalbridge.png";
	this.udpSocket = null;
	this.tcpSocket = null;
	this.connected = false;
	this.connecting = false;
	this.connectStartedAt = 0;
	this.nextConnectAt = 0;
	this.modeSet = {};
	this.framesForwarded = 0;

	this.Initialize = function () {
		rlog("Relay-Dienst startet. tcp=" + typeof tcp + ", udp=" + typeof udp + ".");
		this.startUdp();
		this.connectTcp();
	};

	this.Update = function () {
		if (!this.connected && !this.connecting && Date.now() >= this.nextConnectAt) {
			this.connectTcp();
		}
		if (this.connecting && Date.now() - this.connectStartedAt > 5000) {
			rlog("Verbindung zu OpenRGB dauert zu lange, neuer Versuch spaeter.");
			this.dropTcp();
		}
	};

	this.startUdp = function () {
		if (this.udpSocket) {
			return;
		}
		try {
			this.udpSocket = udp.createSocket();
			this.udpSocket.on("message", this.onUdpMessage.bind(this));
			this.udpSocket.on("error", function (err, msg) {
				rlog("UDP-Fehler: " + String(msg || err));
			});
			this.udpSocket.bind(RELAY_PORT);
			rlog("Lausche auf UDP-Port " + RELAY_PORT + ".");
		} catch (e) {
			rlog("UDP-Port " + RELAY_PORT + " konnte nicht geoeffnet werden: " + String(e));
			this.udpSocket = null;
		}
	};

	this.connectTcp = function () {
		if (this.connected || this.connecting) {
			return;
		}
		this.connecting = true;
		this.connectStartedAt = Date.now();
		const self = this;
		try {
			const socket = tcp.createSocket();
			const onUp = function () {
				if (self.connected) {
					return;
				}
				self.connected = true;
				self.connecting = false;
				self.modeSet = {};
				rlog("Mit OpenRGB verbunden (" + OPENRGB_HOST + ":" + OPENRGB_PORT + ").");
				self.send(CMD_SET_CLIENT_NAME, stringBytes("SignalRGB OpenRGB Bridge (Relay)"), 0);
			};
			const onDown = function () {
				if (self.connected || self.connecting) {
					rlog("Verbindung zu OpenRGB getrennt.");
				}
				self.dropTcp();
			};
			// Ereignisnamen unterscheiden sich je nach SignalRGB-Version - beide Varianten binden.
			const bindings = [["connection", onUp], ["connected", onUp], ["close", onDown], ["disconnected", onDown], ["error", function (err, msg) {
				rlog("TCP-Fehler: " + String(msg || err));
				onDown();
			}], ["message", function () {}]];
			for (let i = 0; i < bindings.length; i++) {
				try {
					socket.on(bindings[i][0], bindings[i][1]);
				} catch (e) {
				}
			}
			this.tcpSocket = socket;
			socket.connect(OPENRGB_HOST, OPENRGB_PORT);
		} catch (e) {
			rlog("TCP-Verbindung konnte nicht aufgebaut werden: " + String(e));
			this.dropTcp();
		}
	};

	this.dropTcp = function () {
		const socket = this.tcpSocket;
		this.tcpSocket = null;
		this.connected = false;
		this.connecting = false;
		this.modeSet = {};
		this.nextConnectAt = Date.now() + 3000;
		if (socket) {
			try {
				socket.close();
			} catch (e) {
			}
		}
	};

	this.send = function (commandId, payload, deviceIndex) {
		if (!this.connected || !this.tcpSocket) {
			return false;
		}
		try {
			this.tcpSocket.send(encodePacket(commandId, payload, deviceIndex));
			return true;
		} catch (e) {
			rlog("Senden an OpenRGB fehlgeschlagen: " + String(e));
			this.dropTcp();
			return false;
		}
	};

	this.onUdpMessage = function (value) {
		let message = value ? (value.data !== undefined ? value.data : value) : null;
		if (typeof message === "string") {
			try {
				message = JSON.parse(message);
			} catch (e) {
				rlogOnce("parse", "Nachricht nicht lesbar: " + String(message).substring(0, 80));
				return;
			}
		}
		if (!message || message.t !== "f" || !Array.isArray(message.c)) {
			return;
		}
		const index = Number(message.i) || 0;
		rlogOnce("first-" + index, "Erste Farben vom Geraet empfangen (OpenRGB-Geraet #" + index + ", " + message.c.length + " LEDs).");
		if (!this.connected) {
			return;
		}
		if (!this.modeSet[index]) {
			this.send(CMD_SET_CUSTOM_MODE, [], index);
			this.modeSet[index] = true;
			rlog("OpenRGB-Geraet #" + index + " auf Direktsteuerung gestellt.");
		}
		if (this.send(CMD_UPDATE_LEDS, encodeUpdateLeds(message.c), index)) {
			this.framesForwarded++;
			rlogOnce("forwarded-" + index, "Erste Farben an OpenRGB-Geraet #" + index + " weitergeleitet. Leuchtet die Karte?");
		}
	};
}
