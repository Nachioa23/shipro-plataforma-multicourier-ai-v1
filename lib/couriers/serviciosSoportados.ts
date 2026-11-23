// =============================================================================
// DEUDA 32+37: Registro de servicios soportados por cada courier (nivel courier).
// =============================================================================
//
// Fuente de verdad de QUE servicios comerciales puede mapear el admin para cada
// courier. Mapea cada codigoServicio al tipoEntrega tecnico que el adapter sabe
// ejecutar HOY. null = el adapter no soporta ese servicio (switch bloqueado en UI).
//
// Se lee SIN instanciar el adapter (no requiere credenciales) — por eso vive en
// un modulo aparte y no como metodo de instancia. Lo consumen: el seed, el
// endpoint admin, y el asistente de alta de courier.
//
// NOTA (DEUDA futura — rediseno de taxonomia de tipos de entrega): el modelo
// actual de tipoEntrega (domicilio/sucursal/inversa/cambio/devolucion) mezcla
// conceptos. El modelo correcto seria 3 grupos (domicilio/sucursal/inversa) con
// subtipos. Cuando se rediseñe, este mapeo apunta a la nueva taxonomia. Por
// ahora apunta al tipoEntrega vigente.
//
// NOTA (DEUDA futura — espacio cliente): este registro es nivel-courier (que
// ofrece Shipro). La disponibilidad por cliente (interseccion con los contratos
// de cada cliente, Modelo A/B) es una capa distinta que vive en CredencialCourier.
//
// inversa_devolucion_dropoff_sucursal mapea a "sucursal" (no a "devolucion")
// porque es una composicion: reutiliza el contrato sucursal->domicilio en sentido
// inverso. Requiere que el courier tenga sucursales.
// =============================================================================

import { normalizarParaComparacion } from "./normalizar";

// Nombres de display por courier (lo que ve el admin en la UI). Las keys son
// los nombres canonicos normalizados (mismas que SERVICIOS_SOPORTADOS). Cuando
// se integre un courier nuevo: agregar aca su display + adapter + servicios.
export const NOMBRES_DISPLAY: Record<string, string> = {
  andreani: "Andreani",
  mocis: "Moci's",
  oca: "OCA",
  correoargentino: "Correo Argentino",
  hopenvios: "Hop Envíos",
  intralog: "Intralog",
  pickit: "Pickit",
};

// Helper: devuelve el nombre de display de un courier, con fallback a la
// version capitalizada del canonico si no esta mapeado (defensa).
export function displayCourier(nombreCanonico: string): string {
  return (
    NOMBRES_DISPLAY[nombreCanonico] ??
    nombreCanonico.charAt(0).toUpperCase() + nombreCanonico.slice(1)
  );
}

// Codigos de los 8 servicios comerciales (identificadores estables).
export const CODIGOS_SERVICIO = [
  "entrega_domicilio_estandar",
  "entrega_domicilio_express",
  "entrega_sucursal",
  "entrega_punto_retiro",
  "entrega_elocker",
  "inversa_cambio",
  "inversa_devolucion_retiro_domicilio",
  "inversa_devolucion_dropoff_sucursal",
] as const;

export type CodigoServicio = (typeof CODIGOS_SERVICIO)[number];

// Labels en espanol para mostrar en UI. Conviven con los codigos (fuente unica
// de verdad). Cuando se agrega un servicio nuevo, se actualizan ambos juntos.
export const LABELS_SERVICIO: Record<CodigoServicio, string> = {
  entrega_domicilio_estandar: "Entrega a domicilio (Estandar)",
  entrega_domicilio_express: "Entrega a domicilio (Express)",
  entrega_sucursal: "Entrega en sucursal",
  entrega_punto_retiro: "Entrega en punto de retiro",
  entrega_elocker: "Entrega en e-locker",
  inversa_cambio: "Cambio",
  inversa_devolucion_retiro_domicilio: "Devolucion con retiro a domicilio",
  inversa_devolucion_dropoff_sucursal: "Devolucion con drop-off en sucursal",
};

// Helper: devuelve el label de un codigo, o el codigo crudo si no esta mapeado
// (defensa para codigos viejos/desconocidos sin romper la UI).
export function labelServicio(codigo: string): string {
  return LABELS_SERVICIO[codigo as CodigoServicio] ?? codigo;
}

// Mapeo por courier: codigoServicio -> capacidad tecnica (tipoEntrega) | null.
// null = el adapter no soporta ese servicio (candado en UI).
// La clave es el nombre canonico del courier (igual que CourierFactory).
export const SERVICIOS_SOPORTADOS: Record<string, Partial<Record<CodigoServicio, string | null>>> = {
  andreani: {
    entrega_domicilio_estandar: "domicilio",
    entrega_domicilio_express: null,
    entrega_sucursal: "sucursal",
    entrega_punto_retiro: null,
    entrega_elocker: null,
    inversa_cambio: "cambio",
    inversa_devolucion_retiro_domicilio: "devolucion",
    inversa_devolucion_dropoff_sucursal: "sucursal",
  },
  mocis: {
    entrega_domicilio_estandar: "domicilio",
    entrega_domicilio_express: null,
    entrega_sucursal: null,
    entrega_punto_retiro: null,
    entrega_elocker: null,
    inversa_cambio: "cambio",
    inversa_devolucion_retiro_domicilio: "devolucion",
    inversa_devolucion_dropoff_sucursal: null,
  },
  oca: {
    entrega_domicilio_estandar: "domicilio",
    entrega_domicilio_express: null,
    entrega_sucursal: "sucursal",
    entrega_punto_retiro: null,
    entrega_elocker: null,
    inversa_cambio: "cambio",
    inversa_devolucion_retiro_domicilio: "devolucion",
    inversa_devolucion_dropoff_sucursal: "sucursal",
  },
  correoargentino: {
    entrega_domicilio_estandar: "domicilio",
    entrega_domicilio_express: "domicilio",
    entrega_sucursal: "sucursal",
    entrega_punto_retiro: null,
    entrega_elocker: null,
    inversa_cambio: null,
    inversa_devolucion_retiro_domicilio: null,
    inversa_devolucion_dropoff_sucursal: null,
  },
  hopenvios: {
    entrega_domicilio_estandar: null,
    entrega_domicilio_express: null,
    entrega_sucursal: "sucursal",
    entrega_punto_retiro: "sucursal",
    entrega_elocker: null,
    inversa_cambio: null,
    inversa_devolucion_retiro_domicilio: null,
    inversa_devolucion_dropoff_sucursal: "sucursal",
  },
  intralog: {
    entrega_domicilio_estandar: "domicilio",   // AMBA/INTERIOR según CP (una zona, no servicios distintos)
    entrega_domicilio_express: null,            // FASE 2 — falta confirmar precio/condiciones con César
    entrega_sucursal: null,                     // PICK UP — FASE 2 (obtenerSucursales aún es stub)
    entrega_punto_retiro: null,
    entrega_elocker: null,
    inversa_cambio: null,                       // no confirmado en doc de Intralog
    inversa_devolucion_retiro_domicilio: null,
    inversa_devolucion_dropoff_sucursal: null,
  },
  // Pickit — MVP (Chat B). Capacidades técnicas del adapter:
  //   - entrega_sucursal / entrega_punto_retiro → PP/dispatch (Pickit Points)
  // Solo punto/sucursal: el contrato Intralog con Pickit NO cubre domicilio
  // (Felipe 2026-11-23). Habilitar domicilio = ampliar contrato (comercial:
  // Cami/César). El adapter sí tiene el path DOM implementado, pero el registry
  // lo deja apagado hasta que el contrato lo cubra. El resto queda null hasta
  // confirmar en QA cuando la UAT levante (V2: SM Same-Day, express, inversas/cambios).
  pickit: {
    entrega_domicilio_estandar: null, // Intralog NO tiene contrato de domicilio con Pickit (Felipe 2026-11-23). Punto/sucursal únicamente. Domicilio = ampliar contrato (comercial, Cami/César).
    entrega_domicilio_express: null,            // V2: Same-Day (SM) — pendiente QA
    entrega_sucursal: "sucursal",
    entrega_punto_retiro: "sucursal",
    entrega_elocker: null,
    inversa_cambio: null,                       // V2
    inversa_devolucion_retiro_domicilio: null,  // V2
    inversa_devolucion_dropoff_sucursal: null,  // V2
  },
};

// Devuelve la capacidad tecnica mapeada para un courier+servicio, o null si no
// esta soportado. Usa normalizarParaComparacion (misma normalizacion que
// CourierFactory) para tolerar apostrofes/acentos/espacios: "Moci's" -> "mocis".
export function capacidadTecnica(
  courierNombre: string,
  codigoServicio: string
): string | null {
  const mapa = SERVICIOS_SOPORTADOS[normalizarParaComparacion(courierNombre)];
  if (!mapa) return null;
  return mapa[codigoServicio as CodigoServicio] ?? null;
}

// Devuelve true si el courier tiene declarado soporte para el servicio.
export function soportaServicio(courierNombre: string, codigoServicio: string): boolean {
  return capacidadTecnica(courierNombre, codigoServicio) !== null;
}

// DEUDA 91 capa 2 (2026-09-02): el helper `adapterSoportaModalidad` (capa 1)
// se removió — el outer catch fatal de cotizador.ts ahora usa `mapaCapacidades`
// (mismo Set que el hot path L568-570), que combina Layer 1 (adapter ceiling via
// registry) + Layer 2 (Shipro catálogo admin-managed). El helper standalone
// quedaba como dead code post CAPA 2. Consultar `mapaCapacidades.get(courier)?.has(modalidad)`
// para "engine ofrece" (combinado ambos layers), o `capacidadTecnica()` para
// "adapter declara" per-codigoServicio (registry-direct, sin admin gate).

// =============================================================================
// DEUDA 32+37 (Fase K): tieneSucursales derivado del servicio entrega_sucursal.
// =============================================================================
// Reemplaza el flag tieneSucursales del modelo Courier — eliminado en esta
// fase. Deriva la verdad TECNICA: si el courier puede manejar sucursales
// segun el adapter (capacidadTecnicaMapeada !== null en entrega_sucursal).
//
// NO depende del estado comercial (activo/inactivo) — el admin puede tener
// el servicio comercialmente apagado pero la capacidad tecnica sigue existiendo.
// Quien necesite "comercialmente activo" lo combina con el .activo del servicio.
//
// Tipo minimo: cualquier objeto que tenga el array de servicios cargado.
// =============================================================================

export interface CourierConServicios {
  servicios: Array<{
    codigoServicio: string;
    capacidadTecnicaMapeada: string | null;
  }>;
}

export function tieneSucursales(courier: CourierConServicios): boolean {
  const sucursal = courier.servicios.find((s) => s.codigoServicio === "entrega_sucursal");
  return sucursal?.capacidadTecnicaMapeada != null;
}
