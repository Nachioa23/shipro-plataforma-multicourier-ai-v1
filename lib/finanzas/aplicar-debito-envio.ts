// ============================================================================
// HELPER — Aplicar DEBITO_ENVIO money-safe (extracción pura de crear.ts).
//
// Encapsula el patrón atómico de débito al crear/destrabar un envío:
//   1. Consultar el ledger (debitoAplicadoEnvio) para calcular el delta.
//   2. Si delta > 0: decrement atómico de Empresa.saldoActivo + create
//      MovimientoFinanciero con saldoPosterior real post-write.
//   3. Si delta <= 0: no-op.
//
// La lógica venía inline en lib/envios/crear.ts (bloque DEUDA 174 Pieza 2
// + DEUDA 136 Fase A). Esta extracción es byte-idéntica en comportamiento
// y permite que otros flujos (p. ej. seed de dataset de DEV) reusen la
// MISMA primitiva sin copiar lógica de plata — espejo del patrón usado
// con lib/envios/aplicar-estado-courier.ts y lib/metricas/calcular-*.ts.
//
// SCOPE: solo wire del débito + movimiento. Las políticas que viven en
// crear.ts (gate rama-aware "debeDebitar", construcción de descripción,
// evaluación de suspensión post-débito) quedan en el caller.
// ============================================================================

import { Prisma } from "@prisma/client";
import {
  debitoAplicadoEnvio,
  type PrismaClientOrTx,
} from "./debito-aplicado";

export interface AplicarDebitoEnvioParams {
  empresaId: number;
  envioId: number;
  /** Monto TARGET (bruto) a cobrarle al envío. El delta real contra el
   *  ledger se calcula adentro — idempotente ante retry/doble-débito. */
  montoObjetivo: Prisma.Decimal;
  tracking: string;
  descripcion: string;
}

export interface ResultadoDebitoEnvio {
  /** Monto EFECTIVAMENTE debitado (target - yaAplicado, siempre > 0). */
  delta: Prisma.Decimal;
  /** Saldo de la empresa DESPUÉS del decrement atómico. */
  saldoPosterior: Prisma.Decimal;
  movimientoId: number;
}

/**
 * Aplica un DEBITO_ENVIO dentro de la transacción dada.
 *
 * Devuelve null cuando el ledger ya tenía debitado >= montoObjetivo
 * (anti-doble-débito): el caller NO tiene que actuar — ninguna fila nueva,
 * saldo intacto.
 *
 * Devuelve ResultadoDebitoEnvio cuando efectivamente se debitó algo. El
 * caller usa saldoPosterior para evaluar suspensión u otras políticas
 * derivadas del saldo real post-write.
 */
export async function aplicarDebitoEnvio(
  tx: PrismaClientOrTx,
  params: AplicarDebitoEnvioParams,
): Promise<ResultadoDebitoEnvio | null> {
  const yaAplicado = await debitoAplicadoEnvio(params.envioId, tx);
  const delta = params.montoObjetivo.sub(yaAplicado);
  if (!delta.gt(0)) return null;

  // DEUDA 136 Fase A: decrement ATÓMICO en lugar de read-then-write.
  // Postgres serializa updates sobre la misma fila → saldoPosterior real
  // post-write se devuelve vía `select`. Patrón byte-idéntico al que vivía
  // inline en crear.ts.
  const empresaActualizada = await tx.empresa.update({
    where: { id: params.empresaId },
    data: { saldoActivo: { decrement: delta } },
    select: { saldoActivo: true },
  });
  const saldoPosterior = empresaActualizada.saldoActivo;

  const mov = await tx.movimientoFinanciero.create({
    data: {
      empresaId: params.empresaId,
      tipo: "DEBITO_ENVIO",
      monto: delta.neg(),
      saldoPosterior,
      referencia: params.tracking,
      descripcion: params.descripcion,
      envioId: params.envioId,
    },
  });

  return { delta, saldoPosterior, movimientoId: mov.id };
}
