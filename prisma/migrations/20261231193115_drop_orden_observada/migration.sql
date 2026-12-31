/*
  Warnings:

  - You are about to drop the `OrdenObservada` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "OrdenObservada" DROP CONSTRAINT "OrdenObservada_empresaId_fkey";

-- DropTable
DROP TABLE "OrdenObservada";
