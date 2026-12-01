// =============================================================================
// Credenciales OCASA (SOAP WSDL Service.asmx).
// =============================================================================
// Auth: SecurityAccess en el soap:Header (UserName + PassWord) — se envía en
// TODAS las operaciones, no hay token de sesión. Los otros campos son datos
// comerciales que OCASA asigna al cliente al firmar el contrato e-commerce.
//
// AcuerdoProducto ("AP") es el código del contrato específico; típicamente uno
// para Estándar (ida) y otro para Inversa. apEstandar es obligatorio; apInversa
// queda opcional para clientes que no contraten inversa.
// =============================================================================

export interface CredencialesOcasa {
  user: string;            // SecurityAccess UserName (= ID del contrato)
  pass: string;            // SecurityAccess PassWord (= clave)
  codigoCliente: string;   // CodigoCliente del request
  sucursalRetiro: string;  // SucursalRetiro del request
  apEstandar: string;      // AcuerdoProducto estándar (ej. 0040012302)
  apInversa?: string;      // AcuerdoProducto inversa (ej. 0040012301)
  baseUrl?: string;        // prod; si falta → sandbox
  sandbox?: boolean;
}

/**
 * Devuelve las credenciales master de Shipro para OCASA, leídas desde .env.local.
 * Solo se usa cuando el cliente NO tiene credenciales propias.
 */
export function obtenerShipro(): CredencialesOcasa {
  const sandboxEnv = process.env.OCASA_SANDBOX?.trim().toLowerCase();
  const sandbox = sandboxEnv === "true" || sandboxEnv === "1";
  return {
    user: process.env.OCASA_USER?.trim() || "",
    pass: process.env.OCASA_PASS?.trim() || "",
    codigoCliente: process.env.OCASA_CODIGO_CLIENTE?.trim() || "",
    sucursalRetiro: process.env.OCASA_SUCURSAL_RETIRO?.trim() || "",
    apEstandar: process.env.OCASA_AP_ESTANDAR?.trim() || "",
    apInversa: process.env.OCASA_AP_INVERSA?.trim() || undefined,
    baseUrl: process.env.OCASA_BASE_URL?.trim() || undefined,
    sandbox,
  };
}

/**
 * Parsea las credenciales propias del cliente. Si están ausentes, vacías o
 * incompletas (faltan user, pass, codigoCliente o apEstandar), LANZA un error
 * específico para que el caller entre al flujo de etiqueta genérica.
 *
 * NO HACE FALLBACK A SHIPRO. Política de negocio (protección financiera).
 * Ver doc en andreani.ts.
 */
export function parsearPropias(json: string | null | undefined): CredencialesOcasa {
  if (!json) {
    throw new Error("CredencialesPropiasFaltantes: JSON vacío o nulo en credencialesJson");
  }
  let parsed: any;
  try {
    parsed = JSON.parse(json);
  } catch {
    console.warn("[credenciales/ocasa] JSON inválido en credenciales propias. Se debe generar etiqueta genérica.");
    throw new Error("CredencialesPropiasInvalidas: JSON malformado");
  }
  if (!parsed.user || !parsed.pass || !parsed.codigoCliente || !parsed.apEstandar) {
    console.warn("[credenciales/ocasa] Credenciales propias incompletas (faltan user/pass/codigoCliente/apEstandar). Se debe generar etiqueta genérica.");
    throw new Error("CredencialesPropiasIncompletas: faltan campos OCASA requeridos");
  }
  return {
    user: parsed.user,
    pass: parsed.pass,
    codigoCliente: parsed.codigoCliente,
    sucursalRetiro: parsed.sucursalRetiro ?? "",
    apEstandar: parsed.apEstandar,
    apInversa: typeof parsed.apInversa === "string" && parsed.apInversa.trim() ? parsed.apInversa.trim() : undefined,
    baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : undefined,
    sandbox: parsed.sandbox === true,
  };
}
