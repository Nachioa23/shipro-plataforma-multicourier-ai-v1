// =============================================================================
// SFCC Mitad A — INGEST de órdenes observadas (observación, NO despacho).
// El cartridge int_shipro en SFCC corre un Job que pagina órdenes del store y
// las POSTea acá con Idempotency-Key = orderNo. Este endpoint NO crea Envío ni
// cotiza; sólo persiste una fila en OrdenObservada para que el Panel la lea
// como fuente externa.
//
// AUTH: Bearer shipro_live_... → proxy.ts clasifica /api/sfcc/orders/import
// como apiKey (API_KEY_EXACT) e inyecta x-empresa-id resuelto desde apiKeyHash.
//
// IDEMPOTENCIA (mold DEUDA 128 del plugin WooCommerce/Tiendanube):
// - pre-check findUnique sobre @@unique([empresaId, source, orderNo]). Replay =
//   { accepted: true, replayed: true } (200). Igual shape para que el cartridge
//   no distinga el camino.
// - race-loser catch sobre P2002 unique violation (dos pushes concurrentes del
//   mismo orderNo) → re-query → replay 200 también. Evita que un P2002 real
//   caiga a 500 y haga retry infinito al cartridge.
//
// POISON-ORDER DURABILITY: cada campo se valida best-effort; si falta o es
// inválido se setea null y se acumula en `problemas` (Json). NUNCA se rechaza
// una orden por un campo malo — el Panel la ve con el flag levantado.
// Estrategia inversa del route de /api/envios (que rechaza datos malformados):
// acá queremos registrar TODO lo que SFCC manda para poder reconciliar luego.
// =============================================================================

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { resolverProvinciaDesdeCP } from "@/lib/geo/resolver-cp";

const SOURCE = "sfcc";

type Problema = { campo: string; detalle: string };

export async function POST(request: Request) {
  // 1) empresaId desde proxy
  const empresaIdHeader = request.headers.get("x-empresa-id");
  if (!empresaIdHeader) {
    return NextResponse.json({ error: "falta empresaId en contexto de auth" }, { status: 500 });
  }
  const empresaId = Number.parseInt(empresaIdHeader, 10);
  if (!Number.isFinite(empresaId)) {
    return NextResponse.json({ error: "falta empresaId en contexto de auth" }, { status: 500 });
  }

  // 2) parse body
  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "json inválido" }, { status: 400 });
  }
  if (body == null || typeof body !== "object") {
    return NextResponse.json({ error: "json inválido" }, { status: 400 });
  }

  // 3) orderNo (body.orderNo | header Idempotency-Key)
  const orderNo = String(body.orderNo ?? request.headers.get("Idempotency-Key") ?? "").trim();
  if (!orderNo) {
    return NextResponse.json({ error: "orderNo requerido" }, { status: 400 });
  }

  // 4) pre-check idempotencia
  const existing = await prisma.ordenObservada.findUnique({
    where: { empresaId_source_orderNo: { empresaId, source: SOURCE, orderNo } },
    select: { id: true },
  });
  if (existing) {
    return NextResponse.json({ accepted: true, replayed: true }, { status: 200 });
  }

  // 5) best-effort parse (poison-order durability)
  const problemas: Problema[] = [];
  const pushProblema = (campo: string, detalle: string) => problemas.push({ campo, detalle });

  // fechaOrden ← body.createdAt (nombre heredado del contrato SFCC; mapea a columna fechaOrden, no al createdAt de la fila).
  let fechaOrden: Date | null = null;
  if (body.createdAt != null) {
    const d = new Date(body.createdAt);
    if (!Number.isNaN(d.getTime())) fechaOrden = d;
    else pushProblema("createdAt", "fecha inválida");
  } else {
    pushProblema("createdAt", "ausente");
  }

  // currency
  let currency: string | null = null;
  if (typeof body.currency === "string" && body.currency.trim()) {
    currency = body.currency.trim();
  } else {
    pushProblema("currency", body.currency == null ? "ausente" : "tipo inválido");
  }

  // status
  let status: string | null = null;
  if (body.status != null) {
    const s = String(body.status).trim().toUpperCase();
    if (s) status = s;
    else pushProblema("status", "vacío");
  } else {
    pushProblema("status", "ausente");
  }

  // buyer
  const buyerNombre = typeof body.buyer?.name === "string" && body.buyer.name ? body.buyer.name : null;
  const buyerEmail = typeof body.buyer?.email === "string" && body.buyer.email ? body.buyer.email : null;
  const buyerTelefono = typeof body.buyer?.phone === "string" && body.buyer.phone ? body.buyer.phone : null;

  // shipping — campos planos
  const envioCodigoPostal =
    body.shipping?.postalCode != null ? String(body.shipping.postalCode).trim() || null : null;
  const envioCiudad =
    typeof body.shipping?.city === "string" && body.shipping.city ? body.shipping.city : null;
  const envioMetodo =
    typeof body.shipping?.method === "string" && body.shipping.method ? body.shipping.method : null;

  // envioProvincia: body first, fallback resolverProvinciaDesdeCP
  let envioProvincia: string | null = null;
  if (typeof body.shipping?.province === "string" && body.shipping.province.trim()) {
    envioProvincia = body.shipping.province.trim();
  } else if (envioCodigoPostal) {
    try {
      const resuelto = await resolverProvinciaDesdeCP(envioCodigoPostal);
      if (resuelto?.provincia) envioProvincia = resuelto.provincia;
      else pushProblema("shipping.province", "no resoluble por CP");
    } catch {
      pushProblema("shipping.province", "error al resolver por CP");
    }
  } else {
    pushProblema("shipping.province", "ausente y sin CP para resolver");
  }

  // direccionEnvio raw (Json)
  const direccionEnvio =
    body.shipping != null && typeof body.shipping === "object" ? body.shipping : null;
  if (direccionEnvio == null) pushProblema("shipping", "ausente");

  // totals — Decimal(12,2): Prisma acepta number|string|Decimal; usamos number si Finite.
  const parseMoney = (v: unknown, campo: string): number | null => {
    if (v == null) {
      pushProblema(campo, "ausente");
      return null;
    }
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    pushProblema(campo, "no numérico");
    return null;
  };
  const totalMercaderia = parseMoney(body.totals?.merchandise, "totals.merchandise");
  const totalEnvio = parseMoney(body.totals?.shipping, "totals.shipping");
  const totalImpuestos = parseMoney(body.totals?.tax, "totals.tax");
  const totalBruto = parseMoney(body.totals?.grand, "totals.grand");

  // items (Json)
  let items: unknown = null;
  if (Array.isArray(body.items)) items = body.items;
  else pushProblema("items", body.items == null ? "ausente" : "no es arreglo");

  // 6) create con race-loser catch
  try {
    await prisma.ordenObservada.create({
      data: {
        empresaId,
        source: SOURCE,
        orderNo,
        fechaOrden,
        currency,
        status,
        buyerNombre,
        buyerEmail,
        buyerTelefono,
        envioProvincia,
        envioCodigoPostal,
        envioCiudad,
        envioMetodo,
        direccionEnvio: direccionEnvio as any,
        totalMercaderia,
        totalEnvio,
        totalImpuestos,
        totalBruto,
        items: items as any,
        problemas: problemas.length ? (problemas as any) : null,
        mileTrackingId: null,
      },
    });
  } catch (e: any) {
    // Race-loser: dos POST concurrentes con mismo (empresaId, source, orderNo)
    // pasan el pre-check findUnique y chocan en el create. P2002 sobre el
    // @@unique → re-query → replay. Mismo mold que app/api/envios/route.ts.
    if (
      e?.code === "P2002" &&
      Array.isArray(e?.meta?.target) &&
      e.meta.target.includes("orderNo")
    ) {
      const racing = await prisma.ordenObservada.findUnique({
        where: { empresaId_source_orderNo: { empresaId, source: SOURCE, orderNo } },
        select: { id: true },
      });
      if (racing) {
        return NextResponse.json({ accepted: true, replayed: true }, { status: 200 });
      }
    }
    console.error("[sfcc/orders/import] error al persistir OrdenObservada:", e);
    return NextResponse.json({ error: "error al persistir" }, { status: 500 });
  }

  return NextResponse.json({ accepted: true, replayed: false }, { status: 200 });
}
