-- Up Migration
-- El código reemplazado responde CODE_EXPIRED aunque exista otro desafío vivo en la interacción.
CREATE INDEX signup_challenges_superseded_interaction_idx
  ON signup_challenges (interaction_uid)
  WHERE superseded_at IS NOT NULL;

-- Down Migration
DROP INDEX signup_challenges_superseded_interaction_idx;
