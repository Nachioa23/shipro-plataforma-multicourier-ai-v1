// ============================================================================
// CRON — Métricas de confiabilidad (DEUDA 186 PIEZA 2, 2026-10-21).
// ============================================================================
// Puebla MetricaConfiabilidad con % on-time end-to-end + Delivery Estimation
// Accuracy (gap promesa-vs-real avg/P50/P90) por (courier, provincia, ventana).
// Espejo del cron metricas-sla pero mide COSAS DISTINTAS — ver DEUDA 186 §5.bis:
//
//   - metricas-sla          → avg(fechaColecta→fechaEntrega) = VELOCIDAD courier
//   - metricas-confiabilidad → % on-time end-to-end (fechaImpresion→fechaEntrega
//                              vs slaPromesaHs) = CONFIABILIDAD
//
// Coexisten (ambos corren diarios, 15 min de separación).
//
// Decisiones (ratificadas por Nacho, documentadas en §5.bis):
//   - 4 ventanas canónicas (90/180/270/360).
//   - On-time ESTRICTO: horasReales <= slaPromesaHs (sin margen de tolerancia).
//   - Granularidad = provincia (lo que ya hay en Envio.destino.provincia).
//   - Umbral muestra = 30. Filas con muestra < 30 se guardan con muestraSuficiente=false.
//   - Provincia NORMALIZADA (toLowerCase+trim) para no fragmentar "Buenos Aires"/
//     "BUENOS AIRES" — corrige el bug conocido de metricas-sla (DEUDA 61).
//   - Filas global (esGlobal=true, provinciaDestino="") agregan todas las
//     provincias por courier/ventana para el fallback Nivel 3 del helper.
//
// MONEY-SAFE: read-only sobre Envio ENTREGADO + escribe SOLO en MetricaConfiabilidad.
//
// Idempotente (upsert manual null-safe); re-ejecución no genera side effects.
//
// La lógica vive en lib/metricas/calcular-confiabilidad.ts para compartirla con
// scripts (ej. seed-dataset-realista). Este route es un wrapper fino.
// ============================================================================

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { recalcularMetricasConfiabilidad } from "@/lib/metricas/calcular-confiabilidad";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET() {
  try {
    const resumen = await recalcularMetricasConfiabilidad(prisma);
    console.log(
      `[cron/metricas-confiabilidad] completo total=${resumen.totalFilasUpserted} ventanas=${JSON.stringify(resumen.ventanas)}`,
    );
    return NextResponse.json(resumen, { status: 200 });
  } catch (error) {
    console.error("[cron/metricas-confiabilidad] Error:", error);
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
