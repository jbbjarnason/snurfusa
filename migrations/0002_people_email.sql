-- Identity from Cloudflare Access: the login email linked to each person.
-- NULL = not linked yet; the next new login takes the first unlinked person.
ALTER TABLE people ADD COLUMN email TEXT;
CREATE UNIQUE INDEX people_email ON people(email);
