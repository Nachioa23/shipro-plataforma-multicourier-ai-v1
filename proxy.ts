import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import prisma from "@/lib/prisma";
import { hashApiKey } from "@/lib/utils/apikey-hash";

const PUBLIC_API_PREFIXES = [
  "/api/auth/",
  "/api/tiendanube/webhooks/", // Webhooks Tiendanube — self-auth via HMAC x-linkedstore-hmac-sha256 (DEUDA 104).
  "/api/shopify/webhooks/", // Webhooks Shopify — self-auth via HMAC-SHA256 base64 (SHOPIFY_API_SECRET) sobre raw body + x-shopify-shop-domain. Cubre orders-paid (Fase 3) + app-uninstalled y los 3 de GDPR (Fase 4).
];
const PUBLIC_API_EXACT = [
  "/api/nps",
  "/api/nps/comentario",
  "/api/nps-empresa",
  "/api/envios/rastreo-publico", // DEUDA 106 pieza 2 mov 1 — rastreo L1 público (sin PII).
  "/api/envios/corregir",
  "/api/geografia/buscar",
  "/api/tiendanube/rates",       // Rates callback de Tiendanube — self-auth via store_id (DEUDA 144).
  "/api/tiendanube/oauth/callback", // Callback OAuth de Tiendanube — self-auth via token de vinculación en state (DEUDA 144).
  "/api/shopify/oauth/callback", // Callback OAuth de Shopify — self-auth via HMAC (SHOPIFY_API_SECRET) + token de vinculación en state + shop-match (Shopify Fase 1, 2026-10-14). NOTA: /api/shopify/install/link queda SESSION-AUTHED (solo admin_shipro/operador_shipro); nunca agregarlo acá.
  "/api/shopify/rates", // Rates callback de Shopify — self-auth via token opaco hasheado en query (?token=...) → hashApiKey → TiendaShopify.rateCallbackTokenHash @unique (Shopify Fase 2, 2026-10-14). Shopify no firma estas requests ni manda shop; el token es la ÚNICA auth.
  "/api/shopify/webhooks/orders-paid", // Webhook ORDERS_PAID de Shopify — self-auth via HMAC-SHA256 base64 (SHOPIFY_API_SECRET) sobre raw body + header x-shopify-shop-domain (Shopify Fase 3, 2026-10-15). Firma OBLIGATORIA antes de parsear.
  "/api/mercadolibre/oauth/callback", // Callback OAuth de Mercado Libre — self-auth via token de vinculación en state (DEUDA 180 MEF Fase 1 step 3).
  "/api/tiendanube/labels/generate", // Labels callback de Tiendanube — self-auth via store_id (DEUDA 144 Momento 3).
  "/api/tiendanube/labels/download", // Descarga del PDF de etiqueta — self-auth via downloadToken (DEUDA 144 Momento 3).
  "/api/tiendanube/labels/cancel",   // Labels callback /cancel de Tiendanube — self-auth via DB lookup del labelId, sin HMAC (DEUDA 104).
  "/api/tiendanube/labels/admin-link", // Admin Link Tiendanube — el merchant llega redirect desde el admin (DEUDA 144 Momento 3).
  "/api/empresa/api-key/via-token", // DEUDA 150 Pieza 2 — setup de API Key vía link tokenizado (auth via token single-use en body/query, no sesión).
  "/api/mercadolibre/webhooks",  // MEF Fase 1 step 4 — receiver de webhooks ML (auth por IP fail-open + GET autenticado con x-format-new; el x-signature/HMAC era de Mercado Pago, no del marketplace; ver DEUDA 180 + fix 2026-09-21).
  "/api/pickit/webhook", // Webhook de tracking de Pickit — self-auth via campo `token` del body (sin HMAC). Dormido sin PICKIT_WEBHOOK_TOKEN.
];
const API_KEY_EXACT = [
  "/api/checkouts",
  "/api/sfcc/orders/import", // SFCC Mitad A — ingest observational orders por API Key (DEUDA 128 idempotency pattern).
];
const DUAL_EXACT = [
  "/api/cotizar",
  "/api/envios/sucursales",
  "/api/envios/buscar",
  "/api/checkouts/evaluar",
];
const CRON_PREFIX = "/api/cron/";

type Kind = "public" | "cron" | "apiKey" | "session" | "dual";

function classify(path: string, method: string): Kind {
  if (PUBLIC_API_PREFIXES.some(p => path.startsWith(p))) return "public";
  if (PUBLIC_API_EXACT.includes(path)) return "public";
  if (path.startsWith(CRON_PREFIX)) return "cron";
  // /api/envios: GET y PUT son sesión (dashboard listing/manifiestos);
  // POST es API Key (e-commerces). El dashboard usa /api/envios/manual.
  if (path === "/api/envios") return method === "POST" ? "apiKey" : "session";
  if (path === "/api/envios/manual") return "session";
  if (DUAL_EXACT.includes(path)) return "dual";
  if (API_KEY_EXACT.includes(path)) return "apiKey";
  return "session";
}

type AuthResult =
  | { ok: true; empresaId: number | null; mode: "apiKey" | "session"; rol?: string; email?: string }
  | { ok: false; response: NextResponse };

async function authByApiKey(authHeader: string): Promise<AuthResult> {
  const match = authHeader.match(/^Bearer\s+(shipro_live_\S+)$/);
  if (!match) {
    return { ok: false, response: NextResponse.json({ error: "API Key requerida" }, { status: 401 }) };
  }
  // TECH 1 (2026-06-18): apiKey ahora se almacena hasheada en BD.
  // Hash incoming + lookup por apiKeyHash (HMAC-SHA256 determinista).
  let hash: string;
  try {
    hash = hashApiKey(match[1]);
  } catch (err) {
    console.error("[proxy.authByApiKey] APIKEY_HMAC_SECRET no configurado:", err);
    return { ok: false, response: NextResponse.json({ error: "Servidor mal configurado" }, { status: 500 }) };
  }
  const empresa = await prisma.empresa.findUnique({
    where: { apiKeyHash: hash },
    select: { id: true, activo: true, apiKeyActiva: true }
  });
  if (!empresa || !empresa.apiKeyActiva || !empresa.activo) {
    return { ok: false, response: NextResponse.json({ error: "API Key inválida o empresa inactiva" }, { status: 401 }) };
  }
  // DEUDA 19: rol="apikey" para distinguir audit logs de origen API vs sesion UI.
  // email queda undefined intencionalmente (apiKey es a nivel empresa, no usuario).
  return { ok: true, empresaId: empresa.id, mode: "apiKey", rol: "apikey" };
}

async function authBySession(request: NextRequest): Promise<AuthResult> {
  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET });
  if (!token) {
    return { ok: false, response: NextResponse.json({ error: "No autenticado" }, { status: 401 }) };
  }
  if (token.empresaId === null) {
    // Usuario shipro (Modo Dios). No pertenece a empresa, no aplica check de empresa activa.
    // DEUDA 19: email preservado por NextAuth default JWT (viene del authorize() en lib/auth.ts).
    return { ok: true, empresaId: null, mode: "session", rol: token.rol, email: token.email ?? undefined };
  }
  // Guard defensivo: si el token NO trae empresaId (undefined por sesión stale/malformada
  // de una build vieja), el findUnique de abajo explotaría con PrismaClientValidationError
  // y devolvería 500. Devolvemos 401 limpio para que el cliente re-loguee.
  if (token.empresaId == null) {
    return { ok: false, response: NextResponse.json({ error: "Sesión inválida" }, { status: 401 }) };
  }
  const empresa = await prisma.empresa.findUnique({
    where: { id: token.empresaId },
    select: { activo: true }
  });
  if (!empresa?.activo) {
    return { ok: false, response: NextResponse.json({ error: "Empresa deshabilitada" }, { status: 401 }) };
  }
  return { ok: true, empresaId: token.empresaId, mode: "session", rol: token.rol, email: token.email ?? undefined };
}

export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  const method = request.method;
  const auth = request.headers.get("authorization") || "";
  const kind = classify(path, method);

  if (kind === "public") return NextResponse.next();

  if (kind === "cron") {
    const expected = `Bearer ${process.env.CRON_SECRET ?? ""}`;
    if (!process.env.CRON_SECRET || auth !== expected) {
      return NextResponse.json({ error: "Cron secret inválido" }, { status: 401 });
    }
    return NextResponse.next();
  }

  let authResult: AuthResult;

  if (kind === "apiKey") {
    authResult = await authByApiKey(auth);
  } else if (kind === "session") {
    authResult = await authBySession(request);
  } else {
    // kind === "dual": si vino Bearer shipro_live_..., probamos api key; sino, session.
    // Un Bearer mal formado o con otro prefijo NO sirve como api key, cae a session
    // (que pedirá cookie de NextAuth y fallará si no la hay).
    const looksLikeApiKey = /^Bearer\s+shipro_live_/.test(auth);
    authResult = looksLikeApiKey
      ? await authByApiKey(auth)
      : await authBySession(request);
  }

  if (!authResult.ok) return authResult.response;

  const headers = new Headers(request.headers);
  headers.set("x-empresa-id", authResult.empresaId === null ? "SHIPRO" : String(authResult.empresaId));
  headers.set("x-auth-mode", authResult.mode);
  if (authResult.rol) headers.set("x-rol", authResult.rol);

  // DEUDA 19: inyectar x-usuario-email para audit log (solo en session — apiKey va sin email).
  if (authResult.email) headers.set("x-usuario-email", authResult.email);

  // DEUDA 19: inyectar x-ip-origen canonico (split por coma para tomar primer IP de la chain).
  const ipRaw = request.headers.get("x-forwarded-for") || request.headers.get("x-real-ip") || "";
  if (ipRaw) {
    const ipFirst = ipRaw.split(",")[0].trim();
    if (ipFirst) headers.set("x-ip-origen", ipFirst);
  }

  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ["/api/:path*"],
};
