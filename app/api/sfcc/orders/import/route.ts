// =============================================================================
// SFCC — INGEST de órdenes y creación de Envío real (vía crearEnvio).
// REEMPLAZA la versión Mitad-A (OrdenObservada) — ahora SFCC entra al flujo
// normal de envíos: idempotencia en Envio, cotización, bloqueos y despacho los
// maneja lib/envios/crear.ts. Esta ruta SÓLO mapea el payload SFCC → CrearEnvioInput
// y llama crearEnvio. NO toca money/dispatch.
//
// AUTH: Bearer shipro_live_... → proxy.ts clasifica /api/sfcc/orders/import
// como apiKey (API_KEY_EXACT) e inyecta x-empresa-id resuelto desde apiKeyHash.
//
// IDEMPOTENCIA (mold DEUDA 128, mirror de app/api/envios/route.ts):
//  - idempotencyKey = orderNo (header Idempotency-Key tiene precedencia si body.orderNo falta).
//  - pre-check findFirst sobre Envio por (empresaId, idempotencyKey). Replay = 200 con
//    { accepted:true, replayed:true, tracking }.
//  - race-loser catch sobre P2002 unique violation → re-query → replay 200.
//
// RESPUESTA: shape alineada con /api/envios para que el cartridge SFCC distinga
// bloqueos (saldo, depósito, credencial, operatividad, datos de paquete) sin
// necesidad de parsear estados crudos — idéntico al plugin WooCommerce/Tiendanube.
// =============================================================================

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { crearEnvio } from "@/lib/envios/crear";
import { resolverProvinciaDesdeCP } from "@/lib/geo/resolver-cp";
import { parseAltura } from "@/lib/utils/parse-direccion";
import { normalizarNombreCourier } from "@/lib/utils/normalizar-courier";

function pickString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function pickFiniteNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resuelve el nombreCourier canónico para una ingesta SFCC con esta precedencia:
 *
 *   (1) [TODO] Mapa explícito método SFCC → courier (no construido aún; cuando
 *       exista, se antepondrá a todo lo demás).
 *   (2) PRIMARIO — Conexion.courierDefaultId de la empresa (plataforma=SFCC).
 *       Fuente de verdad: la UI de Conexiones permite elegir con qué courier
 *       se despacha todo lo que llega vía SFCC.
 *   (3) FALLBACK OPCIONAL — match NFD del shipping.method contra el nombre de
 *       las CredencialCourier activas de la empresa. Solo aplica si (2) no
 *       encontró default y el payload trajo un método con intención de courier.
 *   (4) Sin resolver → `null` → el handler responde 422 SFCC_SIN_COURIER_DEFAULT
 *       y NO llama crearEnvio.
 */
async function resolverNombreCourierSfcc(
  empresaId: number,
  metodoSfcc: string | undefined
): Promise<string | null> {
  // (1) TODO: mapa explícito método → courier (todavía no existe en el schema).

  // (2) PRIMARIO — default por Conexion.
  const conexion = await prisma.conexion.findUnique({
    where: { empresaId_plataforma: { empresaId, plataforma: "SFCC" } },
    include: { courierDefault: true },
  });
  if (conexion?.courierDefault?.nombre) return conexion.courierDefault.nombre;

  // (3) FALLBACK opcional — match por nombre contra CredencialCourier activas.
  if (metodoSfcc) {
    const credenciales = await prisma.credencialCourier.findMany({
      where: { empresaId, activo: true },
      select: { nombreCourier: true },
    });
    const metodoNorm = normalizarNombreCourier(metodoSfcc);
    const match = credenciales.find(
      c => normalizarNombreCourier(c.nombreCourier) === metodoNorm,
    );
    if (match) return match.nombreCourier;
  }

  // (4) No resuelto — el handler decide la respuesta.
  return null;
}

export async function POST(request: Request) {
  // 1) Auth ctx
  const empresaIdHeader = request.headers.get("x-empresa-id");
  if (!empresaIdHeader) {
    return NextResponse.json({ error: "Falta empresaId en el contexto de auth" }, { status: 500 });
  }
  const empresaId = Number.parseInt(empresaIdHeader, 10);
  if (!Number.isFinite(empresaId)) {
    return NextResponse.json({ error: "Falta empresaId en el contexto de auth" }, { status: 500 });
  }

  // 2) Body
  let body: any;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "json inválido" }, { status: 400 }); }
  if (body == null || typeof body !== "object") {
    return NextResponse.json({ error: "json inválido" }, { status: 400 });
  }

  // 3) orderNo + idempotencyKey
  const idempotencyKey = String(body.orderNo ?? request.headers.get("Idempotency-Key") ?? "").trim();
  if (!idempotencyKey) {
    return NextResponse.json({ error: "orderNo requerido" }, { status: 400 });
  }

  // 4) Idempotency pre-check — espejo de app/api/envios/route.ts.
  const existing = await prisma.envio.findFirst({
    where: { empresaId, idempotencyKey },
    select: {
      trackingNumber: true,
      etiquetaUrl: true,
      estadoActual: true,
      courier: { select: { nombre: true } },
    },
  });
  if (existing) {
    return NextResponse.json(
      {
        tracking: existing.trackingNumber,
        etiquetaUrl: existing.etiquetaUrl,
        status: existing.estadoActual,
        courier: existing.courier?.nombre ?? null,
        replayed: true,
      },
      { status: 200, headers: { "Idempotency-Replayed": "true" } },
    );
  }

  // 5) Map SFCC payload → CrearEnvioInput
  const buyer = (body.buyer && typeof body.buyer === "object") ? body.buyer : {};
  const shipping = (body.shipping && typeof body.shipping === "object") ? body.shipping : {};

  const destinatarioNombre = pickString(buyer.name) ?? "";
  const email = pickString(buyer.email);
  const telefono = pickString(buyer.phone);
  const dni = pickString(buyer.dni);

  const cpDestino = pickString(shipping.postalCode) ?? "";
  // Provincia resuelta por CP server-side (fuente autoritativa, NUNCA el stateCode
  // del SFCC payload). crearEnvio internamente re-resuelve igual; lo pasamos por
  // simetría con otras callers (ignorado si crearEnvio no lo lee del input).
  const resuelto = cpDestino ? await resolverProvinciaDesdeCP(cpDestino) : null;
  const provinciaDestino = resuelto?.provincia ?? undefined;

  // Address: estructurado si vino, sino parse de address1 via parseAltura.
  let calle = pickString(shipping.calle) ?? "";
  let altura = pickString(shipping.altura) ?? "";
  const piso = pickString(shipping.piso);
  const dpto = pickString(shipping.dpto);
  if (!calle) {
    const raw = pickString(shipping.address1) ?? "";
    if (raw) {
      const parsed = parseAltura(raw);
      calle = parsed.calle;
      if (!altura && parsed.altura) altura = parsed.altura;
    }
  }
  const localidad = pickString(shipping.city);

  // Peso declarado (kg). Si falta → crearEnvio bloquea en BLOQUEADO_DATOS_PAQUETE
  // (permitirBloqueoPorDeposito=true). NUNCA inventamos peso.
  const pesoReal = pickFiniteNumber(shipping.pesoKg) ?? 0;
  const largoCm = pickFiniteNumber(shipping.largoCm);
  const anchoCm = pickFiniteNumber(shipping.anchoCm);
  const altoCm = pickFiniteNumber(shipping.altoCm);

  // Courier: NFD match contra CredencialCourier de la empresa. Sin match → pasa
  // raw y crearEnvio decide (CourierAusente → 422 en el catch).
  const nombreCourier = await resolverNombreCourierSfcc(
    empresaId,
    pickString(shipping.method) ?? pickString(shipping.methodId),
  );
  if (nombreCourier === null) {
    // Sin side effects → naturalmente idempotente: el cartridge reintenta y
    // pasa cuando el operador setee Conexion.courierDefaultId.
    return NextResponse.json(
      {
        error: "La conexión SFCC de esta empresa no tiene courier por defecto configurado (Conexion.courierDefaultId).",
        code: "SFCC_SIN_COURIER_DEFAULT",
      },
      { status: 422 },
    );
  }

  try {
    const result = await crearEnvio({
      empresaId,
      destinatarioNombre,
      cpDestino,
      pesoReal,
      largoCm,
      anchoCm,
      altoCm,
      nombreCourier,
      calle,
      altura,
      piso,
      dpto,
      dni,
      email,
      telefono,
      localidad,
      provinciaDestino,
      numeroOrden: idempotencyKey,
      idempotencyKey,
      permitirBloqueoPorDeposito: true, // e-commerce flow: nunca rechazar por depósito.
      // valorDeclarado: NO se pasa (seguro server-side).
      // tipoOrigen: default "recoleccion_courier".
    });

    // Flat replay (idéntico shape al handler de /api/envios para que el
    // cartridge SFCC lea los flags de bloqueo sin lógica adicional).
    if (result.bloqueadoPorDeposito) {
      return NextResponse.json({
        success: true,
        tracking: result.trackingNumber,
        etiquetaUrl: null,
        bloqueadoPorDeposito: true,
        status: "BLOQUEADO_DEPOSITO",
        warning:
          "Envío creado pero bloqueado: el cliente no tiene depósito predeterminado configurado.",
        replayed: false,
      });
    }
    if (result.bloqueadoPorCredencial) {
      return NextResponse.json({
        ...result,
        status: "BLOQUEADO_CREDENCIAL",
        bloqueadoPorCredencial: true,
        warning:
          "Envío creado pero bloqueado: credencial Rama A sin dueño configurado.",
        replayed: false,
      });
    }
    if (result.bloqueadoPorOperatividad) {
      return NextResponse.json({
        ...result,
        status: "BLOQUEADO_OPERATIVIDAD",
        bloqueadoPorOperatividad: true,
        warning:
          "Envío creado pero bloqueado: par depósito × courier no operativo.",
        replayed: false,
      });
    }
    if (result.bloqueadoPorSaldo) {
      return NextResponse.json({
        ...result,
        status: "BLOQUEADO_SALDO",
        bloqueadoPorSaldo: true,
        warning: "Envío creado pero bloqueado por falta de saldo.",
        replayed: false,
      });
    }

    return NextResponse.json({ ...result, replayed: false });
  } catch (error: any) {
    // Race-loser idempotency catch — mismo mold que /api/envios.
    if (
      error?.code === "P2002" &&
      Array.isArray(error?.meta?.target) &&
      error.meta.target.includes("idempotencyKey")
    ) {
      const racing = await prisma.envio.findFirst({
        where: { empresaId, idempotencyKey },
        select: {
          trackingNumber: true,
          etiquetaUrl: true,
          estadoActual: true,
          courier: { select: { nombre: true } },
        },
      });
      if (racing) {
        return NextResponse.json(
          {
            tracking: racing.trackingNumber,
            etiquetaUrl: racing.etiquetaUrl,
            status: racing.estadoActual,
            courier: racing.courier?.nombre ?? null,
            replayed: true,
          },
          { status: 200, headers: { "Idempotency-Replayed": "true" } },
        );
      }
      return NextResponse.json(
        { error: "Clave de idempotencia en vuelo.", code: "IDEMPOTENCY_IN_FLIGHT" },
        { status: 409 },
      );
    }

    // Business-error mapping (mirror app/api/envios/route.ts).
    if (error?.message?.startsWith("DepositoNoEncontrado")) {
      return NextResponse.json({ error: "Depósito no encontrado.", code: "DEPOSITO_NO_ENCONTRADO" }, { status: 400 });
    }
    if (error?.message?.startsWith("DepositoInactivo")) {
      return NextResponse.json({ error: "Depósito inactivo.", code: "DEPOSITO_INACTIVO" }, { status: 400 });
    }
    if (error?.message?.startsWith("CourierAusente:")) {
      return NextResponse.json(
        { error: "Falta courier o el nombre no coincide con ninguno dado de alta.", code: "COURIER_AUSENTE" },
        { status: 400 },
      );
    }
    if (error?.message?.startsWith("CourierTimeout:")) {
      return NextResponse.json(
        { error: "El servicio de courier no respondió.", code: "COURIER_TIMEOUT" },
        { status: 503 },
      );
    }
    if (error?.message?.includes("no devolvió tarifas") || error?.message?.includes("no cotiza")) {
      return NextResponse.json(
        { error: "El courier no pudo procesar este envío.", code: "COURIER_REJECTED" },
        { status: 422 },
      );
    }

    console.error("[sfcc/orders/import] error al crear Envío:", error);
    return NextResponse.json({ error: "Error interno al crear el envío." }, { status: 500 });
  }
}
