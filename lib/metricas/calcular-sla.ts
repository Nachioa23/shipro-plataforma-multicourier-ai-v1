// ============================================================================
// lib/metricas/calcular-sla.ts
// ============================================================================
// Núcleo del cron metricas-sla. Función PURA extraída del route para que el
// cron y el seed-dataset-realista.ts compartan EXACTAMENTE la misma lógica.
// Zero cambio de comportamiento vs la versión inline previa.
//
// Mide VELOCIDAD courier = avg(fechaColecta → fechaEntrega) agrupado por
// (courier, provincia) sobre entregados de los últimos 90 días.
//
// MONEY-SAFE: read-only sobre Envio ENTREGADO + escribe SOLO en MetricaSLA.
// Zero touch de Envio, MovimientoFinanciero, saldoActivo, FinanzasEnvio.
// ============================================================================

import type { PrismaClient } from "@prisma/client";

export interface ResumenMetricasSLA {
  rutasProcesadas: number;
  totalEnviosAnalizados: number;
}

export async function recalcularMetricasSLA(
  prisma: PrismaClient,
): Promise<ResumenMetricasSLA> {
  const hace90Dias = new Date();
  hace90Dias.setDate(hace90Dias.getDate() - 90);

  const enviosParaCalculo = await prisma.envio.findMany({
    where: {
      estadoActual: "ENTREGADO",
      fechaColecta: { not: null, gte: hace90Dias },
      fechaEntrega: { not: null },
    },
    select: {
      courierId: true,
      fechaColecta: true,
      fechaEntrega: true,
      destino: { select: { provincia: true } },
    },
  });

  if (enviosParaCalculo.length === 0) {
    return { rutasProcesadas: 0, totalEnviosAnalizados: 0 };
  }

  const mapaMetricas: Record<
    string,
    { totalHoras: number; cantidad: number; courierId: number; provincia: string }
  > = {};

  for (const envio of enviosParaCalculo) {
    if (!envio.destino?.provincia || !envio.fechaColecta || !envio.fechaEntrega) continue;

    const clave = `${envio.courierId}-${envio.destino.provincia}`;
    const difHoras =
      (envio.fechaEntrega.getTime() - envio.fechaColecta.getTime()) / (1000 * 60 * 60);

    if (!mapaMetricas[clave]) {
      mapaMetricas[clave] = {
        totalHoras: 0,
        cantidad: 0,
        courierId: envio.courierId,
        provincia: envio.destino.provincia,
      };
    }
    mapaMetricas[clave].totalHoras += difHoras;
    mapaMetricas[clave].cantidad += 1;
  }

  let procesados = 0;
  for (const clave in mapaMetricas) {
    const item = mapaMetricas[clave];
    const promedio = Math.round(item.totalHoras / item.cantidad);

    await prisma.metricaSLA.upsert({
      where: {
        courierId_provinciaDestino: {
          courierId: item.courierId,
          provinciaDestino: item.provincia,
        },
      },
      update: {
        slaPromedioHs: promedio,
        muestraEnvios: item.cantidad,
        fechaActualizacion: new Date(),
      },
      create: {
        courierId: item.courierId,
        provinciaDestino: item.provincia,
        slaPromedioHs: promedio,
        muestraEnvios: item.cantidad,
      },
    });
    procesados++;
  }

  return { rutasProcesadas: procesados, totalEnviosAnalizados: enviosParaCalculo.length };
}
