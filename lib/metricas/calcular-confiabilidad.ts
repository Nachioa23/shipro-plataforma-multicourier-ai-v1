// ============================================================================
// lib/metricas/calcular-confiabilidad.ts
// ============================================================================
// Núcleo del cron metricas-confiabilidad (DEUDA 186 PIEZA 2). Función PURA
// extraída del route para que el cron y el seed-dataset-realista.ts compartan
// EXACTAMENTE la misma lógica. Zero cambio de comportamiento vs la versión
// inline previa — el route ahora es un wrapper fino que la llama.
//
// Referencia de decisiones: ver header del route (metricas-confiabilidad/route.ts).
//
// MONEY-SAFE: read-only sobre Envio ENTREGADO + escribe SOLO en
// MetricaConfiabilidad. Zero touch de Envio, MovimientoFinanciero, saldoActivo,
// FinanzasEnvio.
// ============================================================================

import type { PrismaClient } from "@prisma/client";
import { normalizarProvincia } from "@/lib/utils/promesa-calibrada";

const VENTANAS_CANONICAS = [90, 180, 270, 360] as const;
const UMBRAL_MUESTRA = 30;

function calcularPercentil(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const ordenados = [...arr].sort((a, b) => a - b);
  const indice = Math.floor(ordenados.length * p);
  return ordenados[Math.min(indice, ordenados.length - 1)];
}

interface AgregadoGrupo {
  courierId: number;
  provinciaNorm: string;
  zoneIdMl?: string | null;
  muestra: number;
  cumplieron: number;
  gaps: number[];
}

export interface ResumenConfiabilidad {
  ok: boolean;
  ventanas: Array<{
    ventanaDias: number;
    enviosAnalizados: number;
    combinacionesPorProvincia: number;
    combinacionesGlobal: number;
    combinacionesPorZonaFlex: number;
    filasUpserted: number;
  }>;
  totalFilasUpserted: number;
}

export async function recalcularMetricasConfiabilidad(
  prisma: PrismaClient,
): Promise<ResumenConfiabilidad> {
  const resumen: ResumenConfiabilidad = {
    ok: true,
    ventanas: [],
    totalFilasUpserted: 0,
  };

  for (const ventanaDias of VENTANAS_CANONICAS) {
    const desde = new Date();
    desde.setDate(desde.getDate() - ventanaDias);

    const envios = await prisma.envio.findMany({
      where: {
        estadoActual: "ENTREGADO",
        fechaEntrega: { not: null },
        fechaImpresion: { gte: desde },
        slaPromesaHs: { not: null },
      },
      select: {
        courierId: true,
        slaPromesaHs: true,
        fechaImpresion: true,
        fechaEntrega: true,
        zoneIdMl: true,
        destino: { select: { provincia: true } },
      },
    });

    const porProvincia = new Map<string, AgregadoGrupo>();
    const porGlobal = new Map<number, AgregadoGrupo>();
    const porZonaFlex = new Map<string, AgregadoGrupo>();

    for (const e of envios) {
      if (!e.fechaEntrega || !e.slaPromesaHs) continue;
      const provNorm = normalizarProvincia(e.destino?.provincia);
      if (!provNorm) continue;

      const horasReales =
        (e.fechaEntrega.getTime() - e.fechaImpresion.getTime()) / (1000 * 60 * 60);
      const cumplio = horasReales <= e.slaPromesaHs;
      const gap = horasReales - e.slaPromesaHs;

      const keyProv = `${e.courierId}|${provNorm}`;
      let grp = porProvincia.get(keyProv);
      if (!grp) {
        grp = {
          courierId: e.courierId,
          provinciaNorm: provNorm,
          muestra: 0,
          cumplieron: 0,
          gaps: [],
        };
        porProvincia.set(keyProv, grp);
      }
      grp.muestra++;
      if (cumplio) grp.cumplieron++;
      grp.gaps.push(gap);

      let glb = porGlobal.get(e.courierId);
      if (!glb) {
        glb = {
          courierId: e.courierId,
          provinciaNorm: "",
          muestra: 0,
          cumplieron: 0,
          gaps: [],
        };
        porGlobal.set(e.courierId, glb);
      }
      glb.muestra++;
      if (cumplio) glb.cumplieron++;
      glb.gaps.push(gap);

      if (e.zoneIdMl) {
        const keyZona = `${e.courierId}|${e.zoneIdMl}`;
        let zna = porZonaFlex.get(keyZona);
        if (!zna) {
          zna = {
            courierId: e.courierId,
            provinciaNorm: "",
            zoneIdMl: e.zoneIdMl,
            muestra: 0,
            cumplieron: 0,
            gaps: [],
          };
          porZonaFlex.set(keyZona, zna);
        }
        zna.muestra++;
        if (cumplio) zna.cumplieron++;
        zna.gaps.push(gap);
      }
    }

    // Envíos sin provincia: cuentan en el global + zona Flex (si aplica).
    for (const e of envios) {
      if (!e.fechaEntrega || !e.slaPromesaHs) continue;
      const provNorm = normalizarProvincia(e.destino?.provincia);
      if (provNorm) continue;

      const horasReales =
        (e.fechaEntrega.getTime() - e.fechaImpresion.getTime()) / (1000 * 60 * 60);
      const cumplio = horasReales <= e.slaPromesaHs;
      const gap = horasReales - e.slaPromesaHs;

      let glb = porGlobal.get(e.courierId);
      if (!glb) {
        glb = {
          courierId: e.courierId,
          provinciaNorm: "",
          muestra: 0,
          cumplieron: 0,
          gaps: [],
        };
        porGlobal.set(e.courierId, glb);
      }
      glb.muestra++;
      if (cumplio) glb.cumplieron++;
      glb.gaps.push(gap);

      if (e.zoneIdMl) {
        const keyZona = `${e.courierId}|${e.zoneIdMl}`;
        let zna = porZonaFlex.get(keyZona);
        if (!zna) {
          zna = {
            courierId: e.courierId,
            provinciaNorm: "",
            zoneIdMl: e.zoneIdMl,
            muestra: 0,
            cumplieron: 0,
            gaps: [],
          };
          porZonaFlex.set(keyZona, zna);
        }
        zna.muestra++;
        if (cumplio) zna.cumplieron++;
        zna.gaps.push(gap);
      }
    }

    let filasUpserted = 0;

    const upsertGrupo = async (
      grupo: AgregadoGrupo,
      tipo: { esGlobal: boolean; zoneIdMl: string | null },
    ): Promise<void> => {
      const porcentajeOnTime = (grupo.cumplieron / grupo.muestra) * 100;
      const sumGap = grupo.gaps.reduce((a, b) => a + b, 0);
      const gapPromedio = sumGap / grupo.muestra;
      const gapP50 = calcularPercentil(grupo.gaps, 0.5);
      const gapP90 = calcularPercentil(grupo.gaps, 0.9);
      const muestraSuficiente = grupo.muestra >= UMBRAL_MUESTRA;

      const provincia = tipo.esGlobal || tipo.zoneIdMl != null ? "" : grupo.provinciaNorm;

      // Upsert manual null-safe: Prisma rechaza `null` en compound uniques via
      // findUnique/upsert.where aunque el schema declare el campo nullable;
      // findFirst sí lo acepta.
      const existente = await prisma.metricaConfiabilidad.findFirst({
        where: {
          courierId: grupo.courierId,
          provinciaDestino: provincia,
          esGlobal: tipo.esGlobal,
          ventanaDias,
          zoneIdMl: tipo.zoneIdMl,
        },
        select: { id: true },
      });
      const dataComun = {
        muestra: grupo.muestra,
        cumplieron: grupo.cumplieron,
        porcentajeOnTime: porcentajeOnTime.toFixed(2),
        gapPromedioHs: gapPromedio.toFixed(2),
        gapP50Hs: gapP50.toFixed(2),
        gapP90Hs: gapP90.toFixed(2),
        muestraSuficiente,
      };
      if (existente) {
        await prisma.metricaConfiabilidad.update({
          where: { id: existente.id },
          data: dataComun,
        });
      } else {
        await prisma.metricaConfiabilidad.create({
          data: {
            courierId: grupo.courierId,
            provinciaDestino: provincia,
            esGlobal: tipo.esGlobal,
            ventanaDias,
            zoneIdMl: tipo.zoneIdMl,
            ...dataComun,
          },
        });
      }
      filasUpserted++;
    };

    for (const grp of porProvincia.values()) {
      await upsertGrupo(grp, { esGlobal: false, zoneIdMl: null });
    }
    for (const glb of porGlobal.values()) {
      await upsertGrupo(glb, { esGlobal: true, zoneIdMl: null });
    }
    for (const zna of porZonaFlex.values()) {
      await upsertGrupo(zna, { esGlobal: false, zoneIdMl: zna.zoneIdMl ?? null });
    }

    resumen.ventanas.push({
      ventanaDias,
      enviosAnalizados: envios.length,
      combinacionesPorProvincia: porProvincia.size,
      combinacionesGlobal: porGlobal.size,
      combinacionesPorZonaFlex: porZonaFlex.size,
      filasUpserted,
    });
    resumen.totalFilasUpserted += filasUpserted;
  }

  return resumen;
}
