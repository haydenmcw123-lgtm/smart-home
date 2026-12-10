// Smart Home proxy: the only thing that ever holds the Govee API key.
// Routes: GET /devices, POST /state {device}, POST /control {device, instance, value}.
// Every request needs the X-HQ-Passcode header. Secrets: GOVEE_API_KEY, HQ_PASSCODE.
import { DurableObject } from "cloudflare:workers";
import config from "../../lights.json";

const GOVEE = "https://openapi.api.govee.com/router/api/v1";
// Only the GitHub Pages site may call this Worker from a browser.
// For local testing, temporarily add "http://localhost:8790" here and redeploy.
const ALLOWED_ORIGINS = ["https://haydenmcw123-lgtm.github.io"];
const LIMIT = 60, WINDOW_MS = 60_000; // at most 60 requests per minute in total

// Rate limiter: a single Durable Object instance keeps the exact recent request times.
export class RateLimiter extends DurableObject {
  hits = [];
  async allow() {
    const now = Date.now();
    this.hits = this.hits.filter((t) => now - t < WINDOW_MS);
    if (this.hits.length >= LIMIT) return false;
    this.hits.push(now);
    return true;
  }
}

const SKU = new Map(config.devices.map((d) => [d.id, d.sku]));
const CONTROLS = {
  powerSwitch: { type: "devices.capabilities.on_off", ok: (v) => v === 0 || v === 1 },
  brightness: { type: "devices.capabilities.range", ok: (v) => Number.isInteger(v) && v >= 1 && v <= 100 },
  colorRgb: { type: "devices.capabilities.color_setting", ok: (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffff },
  colorTemperatureK: { type: "devices.capabilities.color_setting", ok: (v) => Number.isInteger(v) && v >= 2000 && v <= 9000 },
};

function cors(origin) {
  const h = { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin" };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type, X-HQ-Passcode";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

const reply = (origin, status, body) => new Response(JSON.stringify(body), { status, headers: cors(origin) });

// Constant-time comparison so response timing doesn't leak the passcode.
async function samePasscode(given, expected) {
  if (typeof given !== "string" || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 1024) throw new Error("Request too large.");
  try {
    return JSON.parse(text || "{}");
  } catch {
    throw new Error("Body must be JSON.");
  }
}

async function govee(env, method, path, body) {
  const res = await fetch(GOVEE + path, {
    method,
    headers: { "Govee-API-Key": env.GOVEE_API_KEY, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try {
    data = await res.json();
  } catch {
    data = { message: "Govee sent a response that wasn't JSON." };
  }
  // Govee can answer HTTP 200 with an error code in the body; treat that as a failure.
  const ok = res.ok && (data?.code === undefined || data.code === 200);
  // Pass back only Govee's JSON body, never its headers.
  return { status: ok ? 200 : 502, data };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const url = new URL(request.url);

    // Browsers always send Origin on cross-site requests; curl sends none.
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return reply(null, 403, { error: "Origin not allowed." });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });

    if (!(await samePasscode(request.headers.get("X-HQ-Passcode"), env.HQ_PASSCODE)))
      return reply(origin, 401, { error: "Wrong or missing passcode." });

    // One shared counter for every request, wherever it lands.
    const limiter = env.RATE.get(env.RATE.idFromName("all"));
    if (!(await limiter.allow()))
      return reply(origin, 429, { error: "Too many requests. Wait a minute and try again." });

    try {
      if (url.pathname === "/devices" && request.method === "GET") {
        const r = await govee(env, "GET", "/user/devices");
        // Only return devices listed in lights.json.
        if (Array.isArray(r.data?.data)) r.data.data = r.data.data.filter((d) => SKU.has(d.device));
        return reply(origin, r.status, r.data);
      }

      if (url.pathname === "/state" && request.method === "POST") {
        const { device } = await readBody(request);
        if (!SKU.has(device)) return reply(origin, 400, { error: "Unknown device." });
        const r = await govee(env, "POST", "/device/state", {
          requestId: crypto.randomUUID(),
          payload: { sku: SKU.get(device), device },
        });
        return reply(origin, r.status, r.data);
      }

      if (url.pathname === "/control" && request.method === "POST") {
        const { device, instance, value } = await readBody(request);
        if (!SKU.has(device)) return reply(origin, 400, { error: "Unknown device." });
        const c = CONTROLS[instance];
        if (!c) return reply(origin, 400, { error: "Unknown control." });
        if (!c.ok(value)) return reply(origin, 400, { error: "Value out of range." });
        const r = await govee(env, "POST", "/device/control", {
          requestId: crypto.randomUUID(),
          payload: { sku: SKU.get(device), device, capability: { type: c.type, instance, value } },
        });
        return reply(origin, r.status, r.data);
      }

      return reply(origin, 404, { error: "Not found." });
    } catch (e) {
      return reply(origin, 400, { error: e.message || "Bad request." });
    }
  },
};
