import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { procesarEnviosBloqueados } from "@/lib/envios/procesar-bloqueados";
import { aplicarCreditoEmpresa } from "@/lib/finanzas/aplicar-credito-empresa";

// GET: Trae a todas las empresas y sus saldos
export async function GET(request: Request) {
  // DEUDA 87 FAMILIA 3: gate de rol (defense-in-depth).
  const rol = request.headers.get("x-rol") || "";
  if (rol !== "admin_shipro" && rol !== "operador_shipro") {
    return NextResponse.json({ error: "Acceso denegado. Solo equipo Shipro." }, { status: 403 });
  }

  try {
    const empresas = await prisma.empresa.findMany({
      select: {
        id: true,
        nombre: true,
        cuit: true,
        saldoActivo: true,
        modalidadPago: true,
        limiteDescubierto: true,
      },
      orderBy: {
        saldoActivo: 'asc' // Ordenamos de los que más nos deben a los que más saldo tienen
      }
    });

    return NextResponse.json(empresas);
  } catch (error) {
    console.error("Error cargando finanzas admin:", error);
    return NextResponse.json({ error: "Error interno" }, { status: 500 });
  }
}

// POST: Acreditar un pago manual o recarga de saldo
export async function POST(request: Request) {
  // DEUDA 87 FAMILIA 3: gate de rol (defense-in-depth).
  const rol = request.headers.get("x-rol") || "";
  if (rol !== "admin_shipro" && rol !== "operador_shipro") {
    return NextResponse.json({ error: "Acceso denegado. Solo equipo Shipro." }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { empresaId, monto, referencia, notas } = body;

    if (!empresaId || !monto || isNaN(parseFloat(monto))) {
      return NextResponse.json({ error: "Datos inválidos" }, { status: 400 });
    }

    const montoDecimal = new Prisma.Decimal(parseFloat(monto));

    // Transacción segura para evitar desfasajes. La lógica atómica
    // (increment Empresa.saldoActivo + create MovimientoFinanciero con
    // saldoPosterior post-write + tipo derivado del signo) vive extraída en
    // lib/finanzas/aplicar-credito-empresa.ts — comportamiento byte-idéntico al
    // bloque inline previo (DEUDA 136 Fase A). Permite que otros flujos
    // (seed de dev) reusen la MISMA primitiva sin copiar lógica de plata.
    const resultadoCredito = await prisma.$transaction(async (tx) => {
      return aplicarCreditoEmpresa(tx, {
        empresaId: parseInt(empresaId),
        monto: montoDecimal,
        referencia: referencia || "S/R",
        descripcion: notas || "Acreditación de saldo / Pago de liquidación",
      });
    });
    const resultado = {
      nuevoSaldo: resultadoCredito.saldoPosterior,
      movimiento: resultadoCredito.movimiento,
    };

    // Después de recargar saldo: intentar destrabar envíos en BLOQUEADO_SALDO
    // de esa empresa (DEUDA 16). Procesa máx 10 inline; restantes quedan
    // para próxima recarga o un endpoint manual futuro.
    const recovery = await procesarEnviosBloqueados(parseInt(empresaId));

    return NextResponse.json({ success: true, ...resultado, recovery });

  } catch (error: any) {
    console.error("Error al acreditar pago:", error);
    return NextResponse.json({ error: error.message || "Error al procesar el pago" }, { status: 500 });
  }
}