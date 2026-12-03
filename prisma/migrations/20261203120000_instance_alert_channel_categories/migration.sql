-- AlterTable
ALTER TABLE "instance_alert_channels" ADD COLUMN     "categories" TEXT[] DEFAULT ARRAY[]::TEXT[];
