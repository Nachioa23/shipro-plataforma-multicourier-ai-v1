import {
  ICourierIntegrator,
  CotizacionParams,
  DespachoParams,
  SucursalInfo,
  ResultadoBulto,
} from "./CourierInterface";
import type { CredencialesOcasa } from "./credenciales/ocasa";

export type { CredencialesOcasa } from "./credenciales/ocasa";

// =============================================================================
// OcasaAdapter — integración SOAP contra OCASA (wsecommerce2 Service.asmx).
// =============================================================================
// Patrón espejo de OcaAdapter (SOAP sin librerías externas, template strings +
// parseo por regex). DIFERENCIA CLAVE: OCASA exige soap:Header con
// SecurityAccess (UserName + PassWord) en TODAS las operaciones.
//
// WSDL (confirmado 2026-12-01):
//   - Cotizar → Request>CotizarList>Cotizar(CodigoCliente, AcuerdoProducto,
//     SucursalRetiro, CPOrigen, CPDestino, Peso, Volumen).
//   - GenerarPedido → Request>PickupsList>PickupSucursal{Origen, Destino,
//     Detalle(DetallePickup), Cuit(CuitPickupSucursal lowercase)}.
//   - Seguimiento → Request>TranckingList>Tracking{CodigoSeguimiento} (SIC: el
//     WSDL tiene typo "Tracking" en el wrapper → "TranckingList").
//   - ConsultarPuntos → Request>IdPunto. Respuesta: ReturnPunto{Punto, Horarios,
//     Cierre, Servicios}.
//   - Cancelar → Request>CancelarList>Cancelar{CodigoSeguimiento}.
//   - ImprimirEtiqueta → Request>PrintList>Print{CodigoSeguimiento}. Devuelve Url.
//
// NO cableado al CourierFactory ni a serviciosSoportados — el adapter queda
// unreferenced (dead code, cero impacto prod) hasta que QA valide extremos.
//
// TODO-QA:
//   - Unidades Peso (¿kg?) y Volumen (¿cm³?) en Cotizar/Detalle.
//   - Formato de FechaRetiro (hoy YYYY-MM-DD; OCASA podría pedir otro).
//   - Status OK de Cancelar (code 100 / "OK" / etc.).
//   - Catálogo oficial de estados de Seguimiento (hoy: mapeo best-effort por
//     substring; reemplazar por tabla cuando OCASA entregue el catálogo).
//   - Shape ZPL de ImprimirEtiqueta cuando la cuenta no devuelva Url.
// =============================================================================

// DEUDA 141 patrón: timeout + reclasificación de AbortError. 8s alcanza para las
// operaciones típicas (OCASA es SOAP legacy, budget similar a OCA).
const COURIER_TIMEOUT_MS = 8000;
const ETIQUETA_TIMEOUT_MS = 30000; // etiqueta es back-office — 30s uniforme.

async function fetchConTimeout(
  input: string | URL,
  init?: RequestInit,
  timeoutMs: number = COURIER_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (e: any) {
    if (e?.name === "AbortError") {
      throw new Error("CourierTimeout: OCASA no respondió en " + timeoutMs + "ms");
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const OCASA_NS = "http://tempuri.org/";
const OCASA_SANDBOX_URL = "https://wsecommerce2-qa.azurewebsites.net/Service.asmx";

// XML-escape para valores de atributos y contenido.
function xmlEscape(s: string | number | null | undefined): string {
  if (s === null || s === undefined) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Fecha de hoy en YYYY-MM-DD (TODO-QA: confirmar formato que exige OCASA).
function fechaHoyISO(): string {
  const d = new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export class OcasaAdapter implements ICourierIntegrator {
  private baseUrl: string;
  private creds: CredencialesOcasa;

  // UNCONFIRMED: ReturnCotizar.Tarifa viene sin desglose en el WSDL — asumimos
  // neto (mismo criterio conservador que OCA y HOP). Confirmar con OCASA cuando
  // haya cotización real en QA.
  readonly tarifaApiIncluyeIva = false;

  constructor(credenciales: CredencialesOcasa) {
    this.creds = credenciales;
    // Prioridad: creds.baseUrl (env OCASA_BASE_URL o json.baseUrl) > sandbox.
    this.baseUrl = credenciales.baseUrl?.trim() || OCASA_SANDBOX_URL;
  }

  // ==========================================
  // XML HELPERS (sin dependencias — mismo estilo que OcaAdapter).
  // ==========================================

  // SecurityAccess va en el soap:Header. OCASA lo exige en TODAS las
  // operaciones (no hay token de sesión). UserName/PassWord viajan plain:
  // el contrato de OCASA nos pide HTTPS (end-to-end) como única defensa.
  private securityHeader(): string {
    return `<SecurityAccess xmlns="${OCASA_NS}"><UserName>${xmlEscape(this.creds.user)}</UserName><PassWord>${xmlEscape(this.creds.pass)}</PassWord></SecurityAccess>`;
  }

  private buildEnvelope(bodyInner: string): string {
    return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header>${this.securityHeader()}</soap:Header>
  <soap:Body>${bodyInner}</soap:Body>
</soap:Envelope>`;
  }

  private async soapPost(
    method: string,
    bodyInner: string,
    timeoutMs: number = COURIER_TIMEOUT_MS,
  ): Promise<string> {
    const envelope = this.buildEnvelope(bodyInner);
    const res = await fetchConTimeout(
      this.baseUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          SOAPAction: `"${OCASA_NS}${method}"`,
        },
        body: envelope,
      },
      timeoutMs,
    );
    if (!res.ok) {
      throw new Error(`OCASA SOAP ${res.status} en ${method}`);
    }
    return await res.text();
  }

  private parseXmlValue(xml: string, tag: string): string | null {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
    const m = xml.match(re);
    return m ? m[1] : null;
  }

  private parseXmlValues(xml: string, tag: string): string[] {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
    const results: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) results.push(m[1]);
    return results;
  }

  // parseXmlBlocks: alias semántico de parseXmlValues para listas anidadas —
  // devuelve el XML interno (con sub-tags) de cada <tag>…</tag> repetido, para
  // después parsear sus campos con parseXmlValue(bloque, "Campo").
  private parseXmlBlocks(xml: string, tag: string): string[] {
    return this.parseXmlValues(xml, tag);
  }

  // ==========================================
  // 1. COTIZAR (Cotizar → ReturnCotizar)
  // ==========================================
  async cotizar(params: CotizacionParams): Promise<{ servicio: string; precioNeto: number }[]> {
    // UNCONFIRMED (WSDL no documenta unidades): asumimos Peso en kg y Volumen
    // en cm³ (misma lógica que OCA volumen pero sin dividir a m³). CONFIRMAR
    // EN QA con cotización real.
    const pesoKg = params.paquetes.reduce((s, p) => s + (Number(p.pesoKg) || 0), 0);
    const volumenCm3 = params.paquetes.reduce(
      (s, p) =>
        s +
        (Number(p.largoCm) || 0) *
          (Number(p.anchoCm) || 0) *
          (Number(p.altoCm) || 0),
      0,
    );
    const peso = String(pesoKg);
    const volumen = String(Math.round(volumenCm3));

    const body = `<Cotizar xmlns="${OCASA_NS}"><Request><CotizarList><Cotizar><CodigoCliente>${xmlEscape(this.creds.codigoCliente)}</CodigoCliente><AcuerdoProducto>${xmlEscape(this.creds.apEstandar)}</AcuerdoProducto><SucursalRetiro>${xmlEscape(this.creds.sucursalRetiro)}</SucursalRetiro><CPOrigen>${xmlEscape(String(params.cpOrigen))}</CPOrigen><CPDestino>${xmlEscape(String(params.cpDestino))}</CPDestino><Peso>${xmlEscape(peso)}</Peso><Volumen>${xmlEscape(volumen)}</Volumen></Cotizar></CotizarList></Request></Cotizar>`;

    const xml = await this.soapPost("Cotizar", body);

    const status = this.parseXmlValue(xml, "Status");
    const tarifa = this.parseXmlValue(xml, "Tarifa");
    const precioNeto = parseFloat(String(tarifa ?? "").replace(",", "."));
    if (!Number.isFinite(precioNeto) || precioNeto <= 0) {
      console.info(
        `[OCASA] cotizar sin Tarifa (status=${status}) ${params.cpOrigen}→${params.cpDestino}`,
      );
      return [];
    }

    return [{ servicio: "OCASA", precioNeto }];
  }

  // ==========================================
  // 2. DESPACHAR (GenerarPedido → ReturnPickup)
  // UN solo PickupSucursal por request. OCASA agrupa los paquetes en Detalle
  // (Bultos/Peso/Volumen como totales), NO en N requests. La etiqueta NO viaja
  // en esta respuesta — se pide aparte vía ImprimirEtiqueta.
  // ==========================================
  async despachar(
    params: DespachoParams,
  ): Promise<{ tracking: string; etiquetaBase64?: string; etiquetaUrl?: string; bultos?: ResultadoBulto[] }> {
    const esInversa = params.tipoEntrega === "devolucion" || params.tipoEntrega === "cambio";
    const ap = esInversa ? (this.creds.apInversa ?? this.creds.apEstandar) : this.creds.apEstandar;

    const bultos = params.paquetes.length;
    // UNCONFIRMED: unidades (kg / cm³) — TODO-QA.
    const pesoKg = params.paquetes.reduce((s, p) => s + (Number(p.pesoKg) || 0), 0);
    const volumenCm3 = params.paquetes.reduce(
      (s, p) =>
        s +
        (Number(p.largoCm) || 0) *
          (Number(p.anchoCm) || 0) *
          (Number(p.altoCm) || 0),
      0,
    );
    const valorDeclarado = Math.round(
      params.paquetes.reduce((s, p) => s + (Number(p.valorDeclarado) || 0), 0),
    );

    // Origen (16 campos, TitleCase).
    const origenXml = `<Origen>` +
      `<Nombre>${xmlEscape(params.remitente?.nombre ?? "")}</Nombre>` +
      `<Contacto>${xmlEscape(params.remitente?.nombre ?? "")}</Contacto>` +
      `<Domicilio>${xmlEscape(`${params.origen?.calle ?? ""} ${params.origen?.altura ?? ""}`.trim())}</Domicilio>` +
      `<CodigoPostal>${xmlEscape(params.origen?.cp ?? "")}</CodigoPostal>` +
      `<Provincia>${xmlEscape(params.origen?.provincia ?? "")}</Provincia>` +
      `<Localidad>${xmlEscape(params.origen?.localidad ?? "")}</Localidad>` +
      `<Telefono>${xmlEscape(params.remitente?.telefono ?? params.origen?.telefono ?? "")}</Telefono>` +
      `<Mail>${xmlEscape(params.remitente?.email ?? params.origen?.email ?? "")}</Mail>` +
      `<Pais>Argentina</Pais>` +
      `<Agencia>${xmlEscape(this.creds.sucursalRetiro ?? "")}</Agencia>` +
      `<Marca></Marca><Aux1></Aux1><Aux2></Aux2><Aux3></Aux3><CentroCosto></CentroCosto>` +
      `<Documento>${xmlEscape(params.remitente?.cuit ?? "")}</Documento>` +
      `</Origen>`;

    // Destino (16 campos, TitleCase). Agencia = sucursalDestinoId (vacío si domicilio).
    const destinoXml = `<Destino>` +
      `<Nombre>${xmlEscape(params.destinatarioNombre)}</Nombre>` +
      `<Contacto>${xmlEscape(params.destinatarioNombre)}</Contacto>` +
      `<Domicilio>${xmlEscape(`${params.calle} ${params.altura}`.trim())}</Domicilio>` +
      `<CodigoPostal>${xmlEscape(params.cp)}</CodigoPostal>` +
      `<Provincia>${xmlEscape(params.provincia ?? "")}</Provincia>` +
      `<Localidad>${xmlEscape(params.localidad)}</Localidad>` +
      `<Telefono>${xmlEscape(params.telefono)}</Telefono>` +
      `<Mail>${xmlEscape(params.email)}</Mail>` +
      `<Pais>Argentina</Pais>` +
      `<Agencia>${xmlEscape(params.sucursalDestinoId ?? "")}</Agencia>` +
      `<Marca></Marca><Aux1></Aux1><Aux2></Aux2><Aux3></Aux3><CentroCosto></CentroCosto>` +
      `<Documento>${xmlEscape(params.dni)}</Documento>` +
      `</Destino>`;

    // Detalle (DetallePickup). TODO-QA: formato de FechaRetiro, franja horaria.
    const detalleXml = `<Detalle>` +
      `<CodigoCliente>${xmlEscape(this.creds.codigoCliente)}</CodigoCliente>` +
      `<AcuerdoProducto>${xmlEscape(ap)}</AcuerdoProducto>` +
      `<FechaRetiro>${xmlEscape(fechaHoyISO())}</FechaRetiro>` +
      `<HoraRetiroDesde>09:00</HoraRetiroDesde>` +
      `<HoraRetiroHasta>18:00</HoraRetiroHasta>` +
      `<Bultos>${xmlEscape(String(bultos))}</Bultos>` +
      `<Peso>${xmlEscape(String(pesoKg))}</Peso>` +
      `<Volumen>${xmlEscape(String(Math.round(volumenCm3)))}</Volumen>` +
      `<AlternativoCliente>${xmlEscape(params.referencia ?? "")}</AlternativoCliente>` +
      `<ValorDeclarado>${xmlEscape(String(valorDeclarado))}</ValorDeclarado>` +
      `<ValoraCobrar>0</ValoraCobrar>` +
      `<Observacion>${xmlEscape(params.referencia ?? "")}</Observacion>` +
      `</Detalle>`;

    // Cuit (CuitPickupSucursal — ⚠️ LOWERCASE en el WSDL, distinto del resto).
    const cuitXml = `<Cuit>` +
      `<nro>${xmlEscape(params.remitente?.cuit ?? "")}</nro>` +
      `<nombre>${xmlEscape(params.remitente?.nombre ?? "")}</nombre>` +
      `<domicilio>${xmlEscape(`${params.origen?.calle ?? ""} ${params.origen?.altura ?? ""}`.trim())}</domicilio>` +
      `<cp>${xmlEscape(params.origen?.cp ?? "")}</cp>` +
      `<provincia>${xmlEscape(params.origen?.provincia ?? "")}</provincia>` +
      `<localidad>${xmlEscape(params.origen?.localidad ?? "")}</localidad>` +
      `<pais>Argentina</pais>` +
      `</Cuit>`;

    const body = `<GenerarPedido xmlns="${OCASA_NS}"><RequestSucursal><PickupsList><PickupSucursal>${origenXml}${destinoXml}${detalleXml}${cuitXml}</PickupSucursal></PickupsList></RequestSucursal></GenerarPedido>`;

    const xml = await this.soapPost("GenerarPedido", body);

    const returnBlock = this.parseXmlBlocks(xml, "ReturnPickup")[0] ?? xml;
    const status = this.parseXmlValue(returnBlock, "Status")?.trim() ?? "";
    const codigoSeguimiento = this.parseXmlValue(returnBlock, "CodigoSeguimiento")?.trim() ?? "";
    const codigoSeguimientoCambio = this.parseXmlValue(returnBlock, "CodigoSeguimientoCambio")?.trim() ?? "";
    const numeroLote = this.parseXmlValue(returnBlock, "NumeroLote")?.trim() ?? "";

    if (!codigoSeguimiento) {
      throw new Error(
        `OCASA GenerarPedido sin CodigoSeguimiento (status="${status}"). Respuesta: ${xml.slice(0, 300)}`,
      );
    }

    console.log(
      `[OCASA] despacho OK codigoSeguimiento=${codigoSeguimiento} lote=${numeroLote} cambio=${codigoSeguimientoCambio}`,
    );

    return {
      tracking: codigoSeguimiento,
      bultos: [{ tracking: codigoSeguimiento }],
    };
  }

  // ==========================================
  // 3. OBTENER ETIQUETA (ImprimirEtiqueta → ReturnPrintEtiqueta)
  // Descarga por CodigoSeguimiento (NO depende de etiquetaUrl persistida).
  // ==========================================
  async obtenerEtiquetaBuffer(ref: { trackingNumber: string; etiquetaUrl: string | null }): Promise<Uint8Array> {
    const body = `<ImprimirEtiqueta xmlns="${OCASA_NS}"><Request><PrintList><Print><CodigoSeguimiento>${xmlEscape(ref.trackingNumber)}</CodigoSeguimiento></Print></PrintList></Request></ImprimirEtiqueta>`;
    const xml = await this.soapPost("ImprimirEtiqueta", body, ETIQUETA_TIMEOUT_MS);

    const url = this.parseXmlValue(xml, "Url")?.trim() ?? "";
    if (url) {
      const res = await fetchConTimeout(url, { method: "GET" }, ETIQUETA_TIMEOUT_MS);
      if (!res.ok) {
        throw new Error(
          `OCASA: error al descargar etiqueta (HTTP ${res.status}) para ${ref.trackingNumber}`,
        );
      }
      return Buffer.from(await res.arrayBuffer());
    }

    // Fallback shape: la respuesta puede traer ZPL inline en vez de Url (dep.
    // de cómo OCASA configure la cuenta). Por ahora no lo soportamos — el
    // caller cae a etiqueta genérica.
    const zpl = this.parseXmlValue(xml, "ZPL")?.trim() ?? "";
    if (zpl) {
      throw new Error("OCASA etiqueta sin Url (ZPL pendiente)");
    }

    throw new Error(
      `OCASA ImprimirEtiqueta sin Url para ${ref.trackingNumber}. Respuesta: ${xml.slice(0, 300)}`,
    );
  }

  // ==========================================
  // 4. RASTREAR (Seguimiento → ReturnTracking.Header)
  // ⚠️ El wrapper del request es "TranckingList" (typo literal del WSDL).
  // ==========================================
  async rastrear(tracking: string): Promise<string> {
    try {
      const body = `<Seguimiento xmlns="${OCASA_NS}"><Request><TranckingList><Tracking><CodigoSeguimiento>${xmlEscape(tracking)}</CodigoSeguimiento></Tracking></TranckingList></Request></Seguimiento>`;
      const xml = await this.soapPost("Seguimiento", body);

      const headerBlock = this.parseXmlBlocks(xml, "Header")[0] ?? xml;
      const desc = this.parseXmlValue(headerBlock, "DescripcionEstado")?.trim() ?? "";
      const code = this.parseXmlValue(headerBlock, "CodigoEstado")?.trim() ?? "";
      const crudo = desc || code;
      if (!crudo) return "Desconocido";
      return this.traducirEstado(crudo);
    } catch {
      return "Desconocido";
    }
  }

  // ==========================================
  // 5. TRADUCIR ESTADO (OCASA → canónica Shipro)
  // TODO: reemplazar por catálogo oficial cuando OCASA lo entregue. Hoy mapeo
  // best-effort por substring sobre la descripción crudo.lowercase, con
  // pass-through al final (mismo contrato que HOP/OCA).
  // ==========================================
  traducirEstado(estadoCrudo: string): string {
    const raw = String(estadoCrudo).trim();
    const norm = raw
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "");

    if (norm.includes("entreg")) return "ENTREGADO";
    if (norm.includes("transito") || norm.includes("camino")) return "EN_TRANSITO_A_DESTINO";
    if (norm.includes("distribu") || norm.includes("reparto")) return "EN_DISTRIBUCION";
    if (
      norm.includes("retir") ||
      norm.includes("recolec") ||
      norm.includes("admit") ||
      norm.includes("ingres")
    )
      return "PAQUETE_RECOLECTADO";
    if (norm.includes("visita") || norm.includes("ausente") || norm.includes("no entreg"))
      return "VISITA_FALLIDA";
    if (norm.includes("cancel") || norm.includes("anul")) return "CANCELADO";
    if (norm.includes("devol")) return "DEVUELTO_AL_REMITENTE";
    if (norm.includes("sucursal") || norm.includes("agencia")) return "EN_SUCURSAL_DE_DESTINO";

    return estadoCrudo;
  }

  // ==========================================
  // 6. OBTENER SUCURSALES (ConsultarPuntos → ReturnPunto[])
  // TODO-QA: confirmar que IdPunto vacío devuelve todos los puntos del cliente.
  // ==========================================
  async obtenerSucursales(cp: string): Promise<SucursalInfo[]> {
    try {
      const body = `<ConsultarPuntos xmlns="${OCASA_NS}"><Request><IdPunto></IdPunto></Request></ConsultarPuntos>`;
      const xml = await this.soapPost("ConsultarPuntos", body);

      const returnBlocks = this.parseXmlBlocks(xml, "ReturnPunto");
      const sucursales: SucursalInfo[] = [];

      for (const block of returnBlocks) {
        const punto = this.parseXmlBlocks(block, "Punto")[0];
        if (!punto) continue;
        const id = this.parseXmlValue(punto, "IdPunto")?.trim() ?? "";
        if (!id) continue;

        const nombre = this.parseXmlValue(punto, "Nombre")?.trim() ?? "";
        const direccion = this.parseXmlValue(punto, "Domicilio")?.trim() ?? "";
        const cpPunto = this.parseXmlValue(punto, "CodigoPostal")?.trim() ?? "";
        const localidad = this.parseXmlValue(punto, "Localidad")?.trim() ?? "";
        const provincia = this.parseXmlValue(punto, "Provincia")?.trim() ?? "";

        const suc: SucursalInfo = {
          id,
          nombre,
          direccion,
          localidad,
          provincia,
          cp: cpPunto,
        };

        const latRaw = this.parseXmlValue(punto, "Lat")?.trim();
        const lngRaw = this.parseXmlValue(punto, "Lng")?.trim();
        if (latRaw) {
          const lat = parseFloat(latRaw.replace(",", "."));
          if (Number.isFinite(lat)) suc.latitud = lat;
        }
        if (lngRaw) {
          const lng = parseFloat(lngRaw.replace(",", "."));
          if (Number.isFinite(lng)) suc.longitud = lng;
        }

        sucursales.push(suc);
      }

      // Filtro client-side por CP si vino. OCASA devuelve todos los puntos del
      // cliente sin filtro servidor (TODO-QA: confirmar si hay filtro nativo).
      if (cp && cp.trim()) {
        const cpN = cp.trim();
        return sucursales.filter((s) => s.cp === cpN);
      }
      return sucursales;
    } catch (e) {
      console.warn("[OCASA] obtenerSucursales falló:", e instanceof Error ? e.message : String(e));
      return [];
    }
  }

  // ==========================================
  // 7. CANCELAR (Cancelar → ReturnCancelar)
  // TODO-QA: confirmar el Status OK (code 100, "OK", etc.). Hoy: true si el
  // ReturnCancelar devuelve CodigoSeguimiento + Status no vacío y sin "error".
  // ==========================================
  async cancelarEnvio(tracking: string): Promise<boolean> {
    const body = `<Cancelar xmlns="${OCASA_NS}"><Request><CancelarList><Cancelar><CodigoSeguimiento>${xmlEscape(tracking)}</CodigoSeguimiento></Cancelar></CancelarList></Request></Cancelar>`;
    const xml = await this.soapPost("Cancelar", body);

    const returnBlock = this.parseXmlBlocks(xml, "ReturnCancelar")[0] ?? "";
    const codigoSeguimiento = this.parseXmlValue(returnBlock, "CodigoSeguimiento")?.trim() ?? "";
    const status = this.parseXmlValue(returnBlock, "Status")?.trim() ?? "";

    if (codigoSeguimiento && status && !/error|fault|invalid|rechaz/i.test(status)) {
      return true;
    }
    console.warn(
      `[OCASA] cancelación devolvió Status="${status}" codigoSeguimiento="${codigoSeguimiento}" para ${tracking}`,
    );
    return false;
  }
}
