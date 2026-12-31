-- AlterTable
ALTER TABLE "Conexion" ADD COLUMN     "courierDefaultId" INTEGER;

-- AddForeignKey
ALTER TABLE "Conexion" ADD CONSTRAINT "Conexion_courierDefaultId_fkey" FOREIGN KEY ("courierDefaultId") REFERENCES "Courier"("id") ON DELETE SET NULL ON UPDATE CASCADE;
