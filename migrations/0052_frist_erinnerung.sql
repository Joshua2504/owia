-- Erinnerungsmail vor Ablauf der Annahmefrist (services/fristErinnerung.ts):
-- Zeitpunkt der Mail je Entwurf, damit jeder Entwurf höchstens einmal erinnert wird.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS frist_erinnert_at DATETIME NULL;
