-- AlterTable
ALTER TABLE "Direccion" ALTER COLUMN "actualizadoEn" DROP DEFAULT;

-- CreateTable
CREATE TABLE "OrdenObservada" (
    "id" SERIAL NOT NULL,
    "empresaId" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "orderNo" TEXT NOT NULL,
    "fechaOrden" TIMESTAMP(3),
    "currency" TEXT,
    "status" TEXT,
    "buyerNombre" TEXT,
    "buyerEmail" TEXT,
    "buyerTelefono" TEXT,
    "envioProvincia" TEXT,
    "envioCodigoPostal" TEXT,
    "envioCiudad" TEXT,
    "envioMetodo" TEXT,
    "direccionEnvio" JSONB,
    "totalMercaderia" DECIMAL(12,2),
    "totalEnvio" DECIMAL(12,2),
    "totalImpuestos" DECIMAL(12,2),
    "totalBruto" DECIMAL(12,2),
    "items" JSONB,
    "problemas" JSONB,
    "mileTrackingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrdenObservada_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrdenObservada_empresaId_fechaOrden_idx" ON "OrdenObservada"("empresaId", "fechaOrden");

-- CreateIndex
CREATE INDEX "OrdenObservada_empresaId_status_idx" ON "OrdenObservada"("empresaId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "OrdenObservada_empresaId_source_orderNo_key" ON "OrdenObservada"("empresaId", "source", "orderNo");

-- AddForeignKey
ALTER TABLE "OrdenObservada" ADD CONSTRAINT "OrdenObservada_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
