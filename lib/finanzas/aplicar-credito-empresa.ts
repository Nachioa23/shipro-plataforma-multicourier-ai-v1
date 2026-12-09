// ============================================================================
// HELPER — Aplicar crédito manual a la wallet de una empresa (extracción pura).
//
// Encapsula el patrón atómico de crédito/ajuste que vivía inline en
// app/api/admin/finanzas/route.ts POST:
//   1. Increment ATÓMICO de Empresa.saldoActivo con el monto.
//   2. Create MovimientoFinanciero con saldoPosterior real post-write + tipo
//      derivado del signo del monto (INGRESO_MANUAL para créditos, AJUSTE_ADMIN
//      para débitos).
//
// Comportamiento byte-idéntico al que vivía inline. Habilita que otros flujos
// (p. ej. seed de dataset de DEV) reusen la MISMA primitiva sin copiar lógica
// de plata — patrón espejo de aplicar-debito-envio.ts, aplicar-estado-courier.ts
// y calcular-*.ts.
//
// NOTA: a diferencia del débito por envío, NO hay anti-doble-crédito aquí —
// cada llamada crea su movimiento (es acción administrativa manual). Si el
// caller necesita idempotencia (p. ej. cancelaciones), usa helpers específicos
// como creditoAplicadoEnvio + lógica de rama (ver credito-aplicado.ts).
//
// SCOPE: solo wire del crédito + movimiento. Políticas del route (resolución
// de empresaId, destrabe post-crédito via procesarEnviosBloqueados) quedan en
// el caller.
// ============================================================================

import { Prisma } from "@prisma/client";
import type { PrismaClientOrTx } from "./debito-aplicado";

export interface AplicarCreditoEmpresaParams {
  empresaId: number;
  /** Monto a aplicar. Positivo = crédito (INGRESO_MANUAL); negativo = ajuste
   *  descontando (AJUSTE_ADMIN). Mismo criterio que el route admin. */
  monto: Prisma.Decimal;
  referencia: string;
  descripcion: string;
  /** Opcional: fecha custom del movimiento. Si se omite, Prisma aplica
   *  @default(now()) del schema (comportamiento del route en prod). Para el
   *  seed de dev usamos este override para backdatear recargas antes de los
   *  débitos que cubren (cronología realista). */
  fecha?: Date;
}

export interface ResultadoCreditoEmpresa {
  saldoPosterior: Prisma.Decimal;
  movimiento: {
    id: number;
    empresaId: number;
    tipo: string;
    monto: Prisma.Decimal;
    saldoPosterior: Prisma.Decimal;
    referencia: string | null;
    descripcion: string | null;
    envioId: number | null;
    conciliacionRunId: number | null;
    fecha: Date;
  };
}

/**
 * Aplica un crédito/ajuste manual a la wallet de una empresa dentro de la
 * transacción dada.
 *
 * Levanta Error("Empresa no encontrada") ante P2025 (mismo mensaje que el
 * route original — manejado por el caller si es necesario).
 */
export async function aplicarCreditoEmpresa(
  tx: PrismaClientOrTx,
  params: AplicarCreditoEmpresaParams,
): Promise<ResultadoCreditoEmpresa> {
  // DEUDA 136 Fase A: increment ATÓMICO en vez de read-then-write. Postgres
  // serializa updates sobre la misma fila → saldoPosterior real post-write
  // se devuelve vía `select`. Patrón byte-idéntico al que vivía inline.
  const empresaActualizada = await tx.empresa
    .update({
      where: { id: params.empresaId },
      data: { saldoActivo: { increment: params.monto } },
      select: { saldoActivo: true },
    })
    .catch((e) => {
      if ((e as { code?: string }).code === "P2025") {
        throw new Error("Empresa no encontrada");
      }
      throw e;
    });
  const saldoPosterior = empresaActualizada.saldoActivo;

  const movimiento = await tx.movimientoFinanciero.create({
    data: {
      empresaId: params.empresaId,
      tipo: params.monto.gte(0) ? "INGRESO_MANUAL" : "AJUSTE_ADMIN",
      monto: params.monto,
      saldoPosterior,
      referencia: params.referencia,
      descripcion: params.descripcion,
      ...(params.fecha ? { fecha: params.fecha } : {}),
    },
  });

  return { saldoPosterior, movimiento };
}
