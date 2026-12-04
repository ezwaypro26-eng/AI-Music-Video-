-- Baseline the existing Nocturne schema for Prisma Migrate.
-- This migration is marked as applied for existing installations; on a fresh
-- database it creates the original four application tables.
CREATE SCHEMA IF NOT EXISTS "nocturne";

CREATE TABLE "nocturne"."Character" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "visualPrompt" TEXT NOT NULL,
  "refImagePath" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Character_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "nocturne"."Project" (
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "concept" TEXT NOT NULL DEFAULT '',
  "aspectRatio" TEXT NOT NULL DEFAULT '16:9',
  "videoType" TEXT NOT NULL DEFAULT 'narrative',
  "visualStyle" TEXT NOT NULL DEFAULT 'anamorphic-blockbuster',
  "rawLyrics" TEXT NOT NULL DEFAULT '',
  "lyricsJson" TEXT NOT NULL DEFAULT '[]',
  "audioPath" TEXT,
  "vocalStemPath" TEXT,
  "characterId" TEXT,
  "finalVideoPath" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "nocturne"."Scene" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "orderIndex" INTEGER NOT NULL,
  "startSec" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "endSec" DOUBLE PRECISION NOT NULL DEFAULT 4,
  "lyricSegment" TEXT NOT NULL DEFAULT '',
  "shotType" TEXT NOT NULL DEFAULT 'Medium Close-Up',
  "imagePrompt" TEXT NOT NULL DEFAULT '',
  "motionPrompt" TEXT NOT NULL DEFAULT '',
  "castArtistIds" TEXT NOT NULL DEFAULT '[]',
  "imagePath" TEXT,
  "videoPath" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Scene_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "nocturne"."ProjectCast" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "artistId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'Lead Vocalist',
  "appearanceNotes" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProjectCast_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProjectCast_projectId_artistId_key"
  ON "nocturne"."ProjectCast"("projectId", "artistId");
CREATE UNIQUE INDEX "ProjectCast_projectId_sortOrder_key"
  ON "nocturne"."ProjectCast"("projectId", "sortOrder");
CREATE INDEX "ProjectCast_artistId_idx"
  ON "nocturne"."ProjectCast"("artistId");

ALTER TABLE "nocturne"."Project"
  ADD CONSTRAINT "Project_characterId_fkey"
  FOREIGN KEY ("characterId") REFERENCES "nocturne"."Character"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "nocturne"."Scene"
  ADD CONSTRAINT "Scene_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "nocturne"."Project"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "nocturne"."ProjectCast"
  ADD CONSTRAINT "ProjectCast_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "nocturne"."Project"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "nocturne"."ProjectCast"
  ADD CONSTRAINT "ProjectCast_artistId_fkey"
  FOREIGN KEY ("artistId") REFERENCES "nocturne"."Character"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
