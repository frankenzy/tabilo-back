-- Spec 058 : style et centre du QR des tables.
ALTER TABLE "Establishment" ADD COLUMN "qrStyle" TEXT NOT NULL DEFAULT 'dots',
ADD COLUMN "qrCenter" TEXT NOT NULL DEFAULT 'table';
