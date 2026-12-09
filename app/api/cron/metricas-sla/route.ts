// ============================================================================
// CRON — Métricas de velocidad SLA (avg fechaColecta→fechaEntrega por
// courier × provincia, ventana 90 días).
// ============================================================================
// La lógica vive en lib/metricas/calcular-sla.ts para compartirla con scripts
// (ej. seed-dataset-realista). Este route es un wrapper fino.
// ============================================================================

import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { recalcularMetricasSLA } from "@/lib/metricas/calcular-sla";

export async function GET(_request: Request) {
  try {
    const resumen = await recalcularMetricasSLA(prisma);
    if (resumen.totalEnviosAnalizados === 0) {
      return NextResponse.json({ mensaje: "Sin datos suficientes para procesar métricas." });
    }
    return NextResponse.json({
      mensaje: "Métricas SLA actualizadas exitosamente",
      rutasProcesadas: resumen.rutasProcesadas,
      totalEnviosAnalizados: resumen.totalEnviosAnalizados,
    });
  } catch (error) {
    console.error("Error en el Motor Nocturno de SLA:", error);
    return NextResponse.json({ error: "Error interno" }, { status: 500 });
  }
}
